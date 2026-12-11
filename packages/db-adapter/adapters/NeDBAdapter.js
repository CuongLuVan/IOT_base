'use strict';

const fs = require('fs');
const path = require('path');
const { isMainThread } = require('worker_threads');
const { KvAdapter } = require('./KvAdapter');
const { loadOptional } = require('../core/load');
const { DriverUnavailableError } = require('../errors');

const COMPACTION_INTERVAL_MS = 10 * 60 * 1000;

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

/**
 * DB_DRIVER=nedb (maintained fork "@seald-io/nedb", pure JavaScript).
 * DB_PATH is a directory with one append-only file per collection.
 *
 * NeDB keeps EVERY document of an opened collection in RAM and allows ONE process per
 * directory (enforced here with DB_PATH/LOCK): suitable for small data sets only.
 * Filters / sort / aggregation run in JavaScript (createIndex only records the definition).
 *
 * A worker thread of the process that holds the lock (web_manager CSV export) opens the
 * collections read-only: it reads the files as of its open, never rewrites / compacts them
 * and leaves the lock alone.
 */
class NeDBAdapter extends KvAdapter {
  constructor(config) {
    super(config, 'nedb');
    this.stores = new Map();
  }

  async open() {
    try {
      this.Datastore = loadOptional('@seald-io/nedb', 'DB_DRIVER=nedb');
    } catch (error) {
      throw new DriverUnavailableError(error.message, { cause: error, driver: 'nedb' });
    }
    fs.mkdirSync(this.config.path, { recursive: true });
    this.lockFile = path.join(this.config.path, 'LOCK');
    this.readOnly = !isMainThread && this.lockOwner() === process.pid;
    if (!this.readOnly) this.acquireLock();
    this.meta = await this.store('__meta');
  }

  lockOwner() {
    try {
      return Number(fs.readFileSync(this.lockFile, 'utf8')) || null;
    } catch (_) {
      return null;
    }
  }

  writable() {
    if (this.readOnly) {
      throw new DriverUnavailableError('nedb: this worker thread opened DB_PATH read-only (the main thread holds the lock); writes are not possible here', { driver: 'nedb' });
    }
  }

  acquireLock() {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        fs.writeFileSync(this.lockFile, String(process.pid), { flag: 'wx' });
        this.locked = true;
        return;
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        const owner = Number(fs.readFileSync(this.lockFile, 'utf8'));
        if (owner && owner !== process.pid && processAlive(owner)) {
          throw new DriverUnavailableError(
            `nedb: ${this.config.path} đang được tiến trình ${owner} sử dụng (NeDB chỉ cho một tiến trình)`,
            { driver: 'nedb' },
          );
        }
        fs.unlinkSync(this.lockFile); // stale lock of a dead process
      }
    }
  }

  async shut() {
    if (this.readOnly) {
      this.stores.clear();
      return;
    }
    for (const store of this.stores.values()) {
      store.stopAutocompaction();
      // eslint-disable-next-line no-await-in-loop
      await store.compactDatafileAsync();
    }
    this.stores.clear();
    if (this.locked) {
      try {
        fs.unlinkSync(this.lockFile);
      } catch (_) {
        // already removed
      }
      this.locked = false;
    }
  }

  async store(name) {
    let store = this.stores.get(name);
    if (!store && this.readOnly) {
      store = await this.readOnlyStore(name);
      this.stores.set(name, store);
    }
    if (!store) {
      store = new this.Datastore({ filename: path.join(this.config.path, `${encodeURIComponent(name)}.db`) });
      await store.loadDatabaseAsync();
      store.setAutocompactionInterval(COMPACTION_INTERVAL_MS);
      this.stores.set(name, store);
    }
    return store;
  }

  /**
   * In-memory copy of a collection file. NeDB files are append-only lines
   * ({_id, j}, or {$$deleted: true, _id}; the last line of an _id wins); loadDatabase()
   * would rewrite the file, so it is parsed here instead. A trailing partial line (append
   * in progress in the main thread) is ignored.
   */
  async readOnlyStore(name) {
    const store = new this.Datastore({ inMemoryOnly: true });
    const rows = new Map();
    let text = '';
    try {
      text = await fs.promises.readFile(path.join(this.config.path, `${encodeURIComponent(name)}.db`), 'utf8');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    for (const line of text.split('\n')) {
      if (!line) continue;
      let row;
      try {
        row = JSON.parse(line);
      } catch (_) {
        continue;
      }
      if (row.$$indexCreated || row.$$indexRemoved) continue;
      if (row.$$deleted) rows.delete(row._id);
      else rows.set(row._id, { _id: row._id, j: row.j });
    }
    if (rows.size) await store.insertAsync([...rows.values()]);
    return store;
  }

  nsStore(ns) {
    return this.store(ns.name);
  }

  async getMeta(name) {
    const row = await this.meta.findOneAsync({ _id: name });
    return row ? JSON.parse(row.j) : undefined;
  }

  async putMeta(name, value) {
    this.writable();
    if (value === null || value === undefined) await this.meta.removeAsync({ _id: name }, {});
    else await this.meta.updateAsync({ _id: name }, { _id: name, j: JSON.stringify(value) }, { upsert: true });
  }

  async getJson(ns, key) {
    const row = await (await this.nsStore(ns)).findOneAsync({ _id: key });
    return row ? row.j : undefined;
  }

  async putNew(ns, key, json) {
    this.writable();
    try {
      await (await this.nsStore(ns)).insertAsync({ _id: key, j: json });
      return true;
    } catch (error) {
      if (error.errorType === 'uniqueViolated') return false;
      throw error;
    }
  }

  async put(ns, key, json) {
    this.writable();
    await (await this.nsStore(ns)).updateAsync({ _id: key }, { _id: key, j: json }, {});
  }

  async del(ns, key) {
    this.writable();
    return (await (await this.nsStore(ns)).removeAsync({ _id: key }, {})) > 0;
  }

  async countNs(ns) {
    return (await this.nsStore(ns)).getAllData().length;
  }

  async dropNs(ns) {
    this.writable();
    const store = this.stores.get(ns.name);
    if (store) {
      store.stopAutocompaction();
      await store.dropDatabaseAsync();
      this.stores.delete(ns.name);
    } else {
      fs.rmSync(path.join(this.config.path, `${encodeURIComponent(ns.name)}.db`), { force: true });
    }
  }

  async *scan(ns) {
    // Snapshot of the in-memory rows (NeDB holds the whole collection in RAM anyway).
    const rows = (await this.nsStore(ns)).getAllData().map((row) => [row._id, row.j]);
    let count = 0;
    for (const row of rows) {
      yield row;
      if (++count % this.config.batchSize === 0) {
        // eslint-disable-next-line no-await-in-loop
        await new Promise((resolve) => setImmediate(resolve));
      }
    }
  }
}

module.exports = { NeDBAdapter };
