'use strict';

const fs = require('fs');
const { KvAdapter } = require('./KvAdapter');
const { loadOptional } = require('../core/load');
const { duplicateKey, DriverUnavailableError, MongoError } = require('../errors');

const SEP = '\u0000';
const META = `\u0001meta${SEP}`;

/**
 * DB_DRIVER=lmdb (library "lmdb", prebuilt binaries for linux-arm / arm64 / x64).
 * DB_PATH is a directory. One LMDB environment; keys are "<db>.<collection>\0<_id key>".
 * Several processes may open the same environment (LMDB locking). Filters / sort /
 * aggregation run in JavaScript (no secondary indexes: createIndex only records the
 * index definition).
 * Limit: a storage key is at most 1978 bytes (long string _id values are rejected).
 */
class LMDBAdapter extends KvAdapter {
  constructor(config) {
    super(config, 'lmdb');
  }

  capabilities() {
    return { ...super.capabilities(), multiProcess: true };
  }

  async open() {
    let lmdb;
    try {
      lmdb = loadOptional('lmdb', 'DB_DRIVER=lmdb');
    } catch (error) {
      throw new DriverUnavailableError(error.message, { cause: error, driver: 'lmdb' });
    }
    fs.mkdirSync(this.config.path, { recursive: true });
    this.db = lmdb.open({
      path: this.config.path,
      encoding: 'string',
      compression: false,
      mapSize: this.config.lmdbMapSizeMb * 1024 * 1024,
    });
  }

  async shut() {
    if (this.db) await this.db.close();
    this.db = null;
  }

  storageKey(ns, key) {
    const full = `${ns.name}${SEP}${key}`;
    if (Buffer.byteLength(full) > 1978) throw new MongoError(`lmdb: storage key longer than 1978 bytes (${ns.name}, _id too long)`);
    return full;
  }

  async getMeta(name) {
    const value = this.db.get(META + name);
    return value === undefined ? undefined : JSON.parse(value);
  }

  async putMeta(name, value) {
    if (value === null || value === undefined) await this.db.remove(META + name);
    else await this.db.put(META + name, JSON.stringify(value));
  }

  async getJson(ns, key) {
    return this.db.get(this.storageKey(ns, key));
  }

  async putNew(ns, key, json) {
    return this.db.putSync(this.storageKey(ns, key), json, { noOverwrite: true });
  }

  // insertMany in one LMDB transaction (one commit / fsync for the batch).
  async insert(ns, entries, { ordered = true } = {}) {
    await this.register(ns);
    const keys = entries.map((entry) => this.storageKey(ns, entry.key));
    return this.db.transactionSync(() => {
      const inserted = [];
      const errors = [];
      for (let index = 0; index < entries.length; index++) {
        if (this.db.putSync(keys[index], entries[index].json, { noOverwrite: true })) {
          inserted.push(index);
          continue;
        }
        errors.push({ index, error: duplicateKey(ns.name, '_id_', { _id: entries[index].document._id }, { driver: this.name, collection: ns.name }) });
        if (ordered) break;
      }
      return { inserted, errors };
    });
  }

  async put(ns, key, json) {
    await this.db.put(this.storageKey(ns, key), json);
  }

  async del(ns, key) {
    return this.db.remove(this.storageKey(ns, key));
  }

  range(ns) {
    return { start: `${ns.name}${SEP}`, end: `${ns.name}\u0001` };
  }

  async countNs(ns) {
    return this.db.getKeysCount(this.range(ns));
  }

  async dropNs(ns) {
    const keys = Array.from(this.db.getKeys(this.range(ns)));
    this.db.transactionSync(() => keys.forEach((key) => this.db.removeSync(key)));
  }

  async *scan(ns) {
    const prefix = `${ns.name}${SEP}`.length;
    let count = 0;
    for (const { key, value } of this.db.getRange(this.range(ns))) {
      yield [key.slice(prefix), value];
      if (++count % this.config.batchSize === 0) {
        // eslint-disable-next-line no-await-in-loop
        await new Promise((resolve) => setImmediate(resolve));
      }
    }
  }
}

module.exports = { LMDBAdapter };
