'use strict';

const path = require('path');
const { loadOptional } = require('./core/load');

const DRIVERS = Object.freeze(['mongodb', 'sqlite', 'sqlite_json1', 'unqlite', 'lmdb', 'rocksdb', 'nedb']);
const EMBEDDED = Object.freeze(['sqlite', 'sqlite_json1', 'unqlite', 'lmdb', 'rocksdb', 'nedb']);

let dotenvLoaded = false;

// The applications call dotenv.config() themselves, but sometimes after the first
// require('mongoose') / require('db-adapter'). Load .env once (dotenv never overrides
// variables that are already set) so DB_DRIVER is known when the driver is chosen.
function ensureEnv() {
  if (dotenvLoaded || process.env.DB_DRIVER !== undefined) return;
  dotenvLoaded = true;
  try {
    loadOptional('dotenv').config();
  } catch (_) {
    // dotenv is optional.
  }
}

function configError(message) {
  const error = new Error(`[db-adapter] Cấu hình không hợp lệ: ${message}`);
  error.code = 'DB_ADAPTER_CONFIG';
  return error;
}

function readInt(env, name, fallback, min, max) {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw configError(`${name}=${raw} phải là số nguyên từ ${min} đến ${max}`);
  }
  return value;
}

function readBool(env, name, fallback) {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  if (/^(1|true|yes|on)$/i.test(raw)) return true;
  if (/^(0|false|no|off)$/i.test(raw)) return false;
  throw configError(`${name}=${raw} phải là true hoặc false`);
}

/**
 * Reads and validates the configuration. Default driver is "mongodb" so an application
 * without DB_DRIVER keeps its current behaviour.
 */
function readConfig(env = process.env) {
  if (env === process.env) ensureEnv();
  const driver = String(env.DB_DRIVER || 'mongodb').trim().toLowerCase();
  if (!DRIVERS.includes(driver)) {
    throw configError(`DB_DRIVER=${env.DB_DRIVER} không được hỗ trợ. Giá trị hợp lệ: ${DRIVERS.join(' | ')}`);
  }
  const config = {
    driver,
    embedded: EMBEDDED.includes(driver),
    debug: readBool(env, 'DB_DEBUG', false),
    path: env.DB_PATH ? path.resolve(env.DB_PATH) : undefined,
    // Time to wait for a lock held by another process / connection (SQLite busy_timeout).
    lockTimeoutMs: readInt(env, 'DB_QUERY_TIMEOUT_MS', 5000, 0, 600000),
    sqliteCacheKib: readInt(env, 'DB_SQLITE_CACHE_KIB', 2048, 64, 1048576),
    sqliteSynchronous: String(env.DB_SQLITE_SYNCHRONOUS || 'FULL').toUpperCase(),
    // Documents held in memory by an in-memory sort / $group (engines without SQL ORDER BY).
    maxSortDocs: readInt(env, 'DB_MAX_SORT_DOCS', 100000, 1, 100000000),
    maxGroups: readInt(env, 'DB_MAX_GROUPS', 100000, 1, 100000000),
    batchSize: readInt(env, 'DB_BATCH_SIZE', 500, 1, 100000),
    lmdbMapSizeMb: readInt(env, 'DB_LMDB_MAP_SIZE_MB', 1024, 16, 1048576),
  };
  if (!['OFF', 'NORMAL', 'FULL', 'EXTRA'].includes(config.sqliteSynchronous)) {
    throw configError(`DB_SQLITE_SYNCHRONOUS=${env.DB_SQLITE_SYNCHRONOUS} phải là OFF | NORMAL | FULL | EXTRA`);
  }
  if (config.embedded && !config.path) {
    throw configError(`DB_DRIVER=${driver} cần DB_PATH (file với sqlite / sqlite_json1, thư mục với lmdb / rocksdb / nedb)`);
  }
  return config;
}

// "mongodb://user:pass@host/db" -> "mongodb://user:***@host/db" for logs.
function redactUri(uri) {
  return String(uri || '').replace(/\/\/([^:/@]+):([^@]*)@/, '//$1:***@');
}

module.exports = { readConfig, redactUri, configError, DRIVERS, EMBEDDED };
