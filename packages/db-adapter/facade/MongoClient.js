'use strict';

const { EventEmitter } = require('events');
const { Db } = require('./Db');
const { readConfig, redactUri } = require('../config');
const { acquireAdapter } = require('../DatabaseFactory');
const { NotSupportedError } = require('../errors');

// Database name of a connection string ("mongodb://host:27017/iot?x=1" -> "iot").
// Database name = path of the connection string. The scheme is optional: mqttClient builds
// APP_MONGO + ':' + APP_MONGO_PORT + '/' + APP_MONGO_TABLE, which gives "undefined:undefined/iot"
// when the APP_MONGO* host variables are left empty for an embedded engine.
function databaseFromUri(uri) {
  const match = /^(?:[a-z0-9+.-]+:\/\/)?[^/]*\/([^?#/]+)/i.exec(String(uri || ''));
  if (!match) return undefined;
  try {
    return decodeURIComponent(match[1]);
  } catch (_) {
    return match[1];
  }
}

/**
 * MongoDB Native Driver compatible MongoClient for the embedded engines
 * (DB_DRIVER = sqlite | sqlite_json1 | lmdb | rocksdb | nedb).
 *
 * The connection string is only used for its database name; the data lives in DB_PATH.
 * Like driver 6, operations connect automatically when connect() was not called.
 */
class MongoClient extends EventEmitter {
  constructor(url, options = {}) {
    super();
    this.url = url;
    this.options = { ...options };
    this.config = options.dbAdapterConfig || readConfig();
    this.defaultDb = options.dbName || databaseFromUri(url) || 'test';
    this.dbs = new Map();
    this.handle = null;
    this.connecting = null;
    if (this.config.debug) console.debug(`[db-adapter] MongoClient(${redactUri(url)}) -> ${this.config.driver} ${this.config.path}`);
  }

  static async connect(url, options) {
    return new MongoClient(url, options).connect();
  }

  async connect() {
    await this.ensureConnected();
    return this;
  }

  async ensureConnected() {
    if (this.handle) return this.handle.adapter;
    if (!this.connecting) {
      this.connecting = acquireAdapter(this.config).then((handle) => {
        this.handle = handle;
        this.emit('open', this);
        return handle;
      }).finally(() => {
        this.connecting = null;
      });
    }
    return (await this.connecting).adapter;
  }

  db(name) {
    const dbName = name || this.defaultDb;
    let db = this.dbs.get(dbName);
    if (!db) {
      db = new Db(this, dbName);
      this.dbs.set(dbName, db);
    }
    return db;
  }

  async close() {
    if (this.connecting) await this.connecting.catch(() => {});
    if (!this.handle) return;
    const handle = this.handle;
    this.handle = null;
    await handle.release();
    this.emit('close');
  }

  startSession() {
    throw new NotSupportedError(`Sessions / transactions are not supported by DB_DRIVER=${this.config.driver}`);
  }

  async withSession() {
    throw new NotSupportedError(`Sessions / transactions are not supported by DB_DRIVER=${this.config.driver}`);
  }

  watch() {
    throw new NotSupportedError('Change streams are not supported by db-adapter');
  }
}

module.exports = { MongoClient, databaseFromUri };
