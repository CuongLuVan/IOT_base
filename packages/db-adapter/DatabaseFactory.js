'use strict';

const { readConfig } = require('./config');
const { DriverUnavailableError } = require('./errors');

/**
 * Chooses the storage adapter for DB_DRIVER. Adapters are required lazily: the library
 * of an engine that is not selected is never loaded and does not need to be installed.
 */
const ADAPTERS = Object.freeze({
  sqlite: () => require('./adapters/SQLiteAdapter').SQLiteAdapter,
  sqlite_json1: () => require('./adapters/SQLiteJson1Adapter').SQLiteJson1Adapter,
  lmdb: () => require('./adapters/LMDBAdapter').LMDBAdapter,
  rocksdb: () => require('./adapters/RocksDBAdapter').RocksDBAdapter,
  nedb: () => require('./adapters/NeDBAdapter').NeDBAdapter,
});

const UNAVAILABLE = Object.freeze({
  unqlite:
    'DB_DRIVER=unqlite không dùng được: thư viện Node.js duy nhất ("unqlite" 0.3.x, binding nan) chỉ có '
    + 'store / fetch / append / delete theo khóa, KHÔNG có duyệt dữ liệu (cursor) nên không thể thực hiện find() / '
    + 'count / aggregate, chỉ ghi xuống đĩa khi close(), phải biên dịch native khi cài và không còn được bảo trì. '
    + 'Hãy dùng DB_DRIVER=sqlite_json1 (khuyên dùng), sqlite hoặc lmdb.',
});

/** Shared adapter per (driver, path) inside one process: one file handle, one write lock. */
const shared = new Map();

function createAdapter(config = readConfig()) {
  if (UNAVAILABLE[config.driver]) {
    throw new DriverUnavailableError(UNAVAILABLE[config.driver], { driver: config.driver });
  }
  const load = ADAPTERS[config.driver];
  if (!load) throw new DriverUnavailableError(`DB_DRIVER=${config.driver} không có adapter nhúng`, { driver: config.driver });
  const Adapter = load();
  return new Adapter(config);
}

/**
 * Opens (or reuses) the adapter for this configuration. Reference-counted: the store is
 * closed when the last client using it is closed.
 */
async function acquireAdapter(config = readConfig()) {
  const key = `${config.driver}|${config.path}`;
  let entry = shared.get(key);
  if (!entry) {
    const adapter = createAdapter(config);
    entry = { adapter, users: 0, ready: adapter.connect() };
    shared.set(key, entry);
    entry.ready.catch(() => shared.delete(key));
  }
  await entry.ready;
  entry.users++;
  return {
    adapter: entry.adapter,
    release: async () => {
      entry.users--;
      if (entry.users === 0 && shared.get(key) === entry) {
        shared.delete(key);
        await entry.adapter.close();
      }
    },
  };
}

module.exports = { createAdapter, acquireAdapter, UNAVAILABLE };
