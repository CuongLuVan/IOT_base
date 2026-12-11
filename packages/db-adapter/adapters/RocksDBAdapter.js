'use strict';

const fs = require('fs');
const { isMainThread } = require('worker_threads');
const { KvAdapter } = require('./KvAdapter');
const { loadOptional } = require('../core/load');
const { DriverUnavailableError } = require('../errors');

const SEP = '\u0000';
const META = `\u0001meta${SEP}`;

function promisify(fn) {
  return new Promise((resolve, reject) => fn((error, value) => (error ? reject(error) : resolve(value))));
}

/**
 * DB_DRIVER=rocksdb (library "rocksdb" 5.x from the Level project, prebuilt binaries for
 * linux-arm / arm64 / x64). The package is marked "Discontinued" upstream: it still
 * works but receives no fixes. DB_PATH is a directory.
 *
 * RocksDB allows ONE process per directory (LOCK file): the web application and the MQTT
 * logger cannot share the same DB_PATH. A worker thread of the process that holds the
 * lock (web_manager CSV export) opens the directory read-only instead: it sees the data
 * as of its open and cannot write. Filters / sort / aggregation run in JavaScript
 * (no secondary indexes: createIndex only records the index definition).
 * Memory: block cache 8 MB, write buffer 4 MB (tuned for 256 MB devices).
 */
class RocksDBAdapter extends KvAdapter {
  constructor(config) {
    super(config, 'rocksdb');
  }

  async open() {
    let rocksdb;
    try {
      rocksdb = loadOptional('rocksdb', 'DB_DRIVER=rocksdb');
    } catch (error) {
      throw new DriverUnavailableError(error.message, { cause: error, driver: 'rocksdb' });
    }
    fs.mkdirSync(this.config.path, { recursive: true });
    const options = {
      createIfMissing: true,
      cacheSize: 8 * 1024 * 1024,
      writeBufferSize: 4 * 1024 * 1024,
      maxOpenFiles: 64,
    };
    this.readOnly = false;
    this.db = rocksdb(this.config.path);
    try {
      await promisify((callback) => this.db.open(options, callback));
    } catch (error) {
      if (/lock/i.test(error.message) && !isMainThread) {
        this.db = rocksdb(this.config.path);
        await promisify((callback) => this.db.open({ ...options, createIfMissing: false, readOnly: true }, callback));
        this.readOnly = true;
        return;
      }
      if (/lock/i.test(error.message)) {
        throw new DriverUnavailableError(
          `rocksdb: ${this.config.path} đang được một tiến trình khác mở (RocksDB chỉ cho một tiến trình). ${error.message}`,
          { cause: error, driver: 'rocksdb' },
        );
      }
      throw error;
    }
  }

  async shut() {
    if (this.db) await promisify((callback) => this.db.close(callback));
    this.db = null;
  }

  async read(key) {
    try {
      return await promisify((callback) => this.db.get(key, { asBuffer: false }, callback));
    } catch (error) {
      if (error.notFound || /NotFound/i.test(error.message)) return undefined;
      throw error;
    }
  }

  async getMeta(name) {
    const value = await this.read(META + name);
    return value === undefined ? undefined : JSON.parse(value);
  }

  writable() {
    if (this.readOnly) {
      throw new DriverUnavailableError('rocksdb: this worker thread opened DB_PATH read-only (the main thread holds the lock); writes are not possible here', { driver: 'rocksdb' });
    }
  }

  async putMeta(name, value) {
    this.writable();
    if (value === null || value === undefined) await promisify((callback) => this.db.del(META + name, callback));
    else await promisify((callback) => this.db.put(META + name, JSON.stringify(value), callback));
  }

  async getJson(ns, key) {
    return this.read(`${ns.name}${SEP}${key}`);
  }

  // Called inside runWrite (single process + in-process write lock): get then put is atomic.
  async putNew(ns, key, json) {
    this.writable();
    const storageKey = `${ns.name}${SEP}${key}`;
    if ((await this.read(storageKey)) !== undefined) return false;
    await promisify((callback) => this.db.put(storageKey, json, callback));
    return true;
  }

  async put(ns, key, json) {
    this.writable();
    await promisify((callback) => this.db.put(`${ns.name}${SEP}${key}`, json, callback));
  }

  async del(ns, key) {
    this.writable();
    const storageKey = `${ns.name}${SEP}${key}`;
    if ((await this.read(storageKey)) === undefined) return false;
    await promisify((callback) => this.db.del(storageKey, callback));
    return true;
  }

  async *entries(ns, { values = true } = {}) {
    const prefix = `${ns.name}${SEP}`;
    const iterator = this.db.iterator({
      gte: prefix, lt: `${ns.name}\u0001`, keyAsBuffer: false, valueAsBuffer: false, values,
    });
    try {
      let count = 0;
      for (;;) {
        // eslint-disable-next-line no-await-in-loop
        const entry = await new Promise((resolve, reject) => iterator.next((error, key, value) => (error ? reject(error) : resolve(key === undefined ? null : [key, value]))));
        if (!entry) return;
        yield [entry[0].slice(prefix.length), entry[1]];
        if (++count % this.config.batchSize === 0) {
          // eslint-disable-next-line no-await-in-loop
          await new Promise((resolve) => setImmediate(resolve));
        }
      }
    } finally {
      await new Promise((resolve) => iterator.end(() => resolve()));
    }
  }

  scan(ns) {
    return this.entries(ns);
  }

  async countNs(ns) {
    let count = 0;
    // eslint-disable-next-line no-unused-vars
    for await (const _ of this.entries(ns, { values: false })) count++;
    return count;
  }

  async dropNs(ns) {
    this.writable();
    const keys = [];
    for await (const [key] of this.entries(ns, { values: false })) keys.push(`${ns.name}${SEP}${key}`);
    if (keys.length) await promisify((callback) => this.db.batch(keys.map((key) => ({ type: 'del', key })), callback));
  }
}

module.exports = { RocksDBAdapter };
