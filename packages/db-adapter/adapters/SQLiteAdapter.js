'use strict';

const { KvAdapter } = require('./KvAdapter');
const { SqliteConnection } = require('./sqliteDriver');
const { FORMAT_VERSION } = require('../core/Serializer');
const { MongoError } = require('../errors');

const META_TABLE = '__docdb_meta';

function quoteIdent(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}

function escapeLike(text) {
  return String(text).replace(/[\\%_]/g, (char) => `\\${char}`);
}

/**
 * DB_DRIVER=sqlite: one SQLite file (DB_PATH), one table per collection
 * ("<db>.<collection>": rid INTEGER PRIMARY KEY, id TEXT UNIQUE, doc TEXT).
 * Documents are JSON text; filters / sort run in JavaScript over a scan read in batches
 * (keyset pagination on rid, no statement stays open between batches).
 *
 * Several processes may use the same file: WAL journal, writes in BEGIN IMMEDIATE
 * transactions, busy_timeout = DB_QUERY_TIMEOUT_MS.
 */
class SQLiteAdapter extends KvAdapter {
  constructor(config, name = 'sqlite') {
    super(config, name);
    this.tables = new Set();
  }

  capabilities() {
    return { ...super.capabilities(), transactions: false, multiProcess: true };
  }

  async open() {
    this.sql = new SqliteConnection(this.config.path, {
      lockTimeoutMs: this.config.lockTimeoutMs,
      cacheKib: this.config.sqliteCacheKib,
      synchronous: this.config.sqliteSynchronous,
    });
    this.sql.exec(`CREATE TABLE IF NOT EXISTS ${META_TABLE} (name TEXT PRIMARY KEY, value TEXT NOT NULL)`);
    const format = this.sql.get(`SELECT value FROM ${META_TABLE} WHERE name = 'format'`);
    if (!format) this.sql.run(`INSERT OR IGNORE INTO ${META_TABLE} (name, value) VALUES ('format', ?)`, String(FORMAT_VERSION));
    else if (Number(format.value) !== FORMAT_VERSION) {
      throw new MongoError(`DB_PATH ${this.config.path}: storage format ${format.value} is not supported (expected ${FORMAT_VERSION})`);
    }
  }

  async shut() {
    if (this.sql) {
      try {
        this.sql.exec('PRAGMA optimize');
      } catch (_) {
        // read-only or busy: not needed for correctness
      }
      this.sql.close();
    }
    this.sql = null;
  }

  async ping() {
    this.sql.get('SELECT 1');
    return { ok: 1 };
  }

  inWriteTransaction(fn) {
    this.sql.exec('BEGIN IMMEDIATE');
    return Promise.resolve()
      .then(fn)
      .then(
        (result) => {
          this.sql.exec('COMMIT');
          return result;
        },
        (error) => {
          // MongoDB keeps the writes done before an error (no multi-document rollback).
          try {
            this.sql.exec('COMMIT');
          } catch (_) {
            try {
              this.sql.exec('ROLLBACK');
            } catch (__) {
              // nothing to roll back
            }
          }
          throw error;
        },
      );
  }

  tableName(ns) {
    return quoteIdent(ns.name);
  }

  tableExists(ns) {
    if (this.tables.has(ns.name)) return true;
    const found = this.sql.get("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ?", ns.name);
    if (found) this.tables.add(ns.name);
    return Boolean(found);
  }

  ensureTable(ns) {
    if (this.tables.has(ns.name)) return;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS ${this.tableName(ns)} (rid INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, doc TEXT NOT NULL)`);
    this.tables.add(ns.name);
    this.afterCreateTable(ns);
  }

  // Hook for sqlite_json1.
  afterCreateTable() {}

  async register(ns) {
    this.ensureTable(ns);
  }

  async listCollections(db) {
    return this.sql
      .all("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE ? ESCAPE '\\'", `${escapeLike(db)}.%`)
      .map((row) => row.name.slice(db.length + 1));
  }

  async dropNs(ns) {
    this.sql.exec(`DROP TABLE IF EXISTS ${this.tableName(ns)}`);
    this.tables.delete(ns.name);
  }

  async dropCollection(ns) {
    const existed = this.tableExists(ns);
    await this.dropNs(ns);
    await this.putMeta(`indexes:${ns.name}`, null);
    this.afterDropTable(ns);
    return existed;
  }

  afterDropTable() {}

  async dropDatabase(db) {
    for (const collection of await this.listCollections(db)) {
      // eslint-disable-next-line no-await-in-loop
      await this.dropCollection({ db, collection, name: `${db}.${collection}` });
    }
    return true;
  }

  async getMeta(name) {
    const row = this.sql.get(`SELECT value FROM ${META_TABLE} WHERE name = ?`, name);
    return row ? JSON.parse(row.value) : undefined;
  }

  async putMeta(name, value) {
    if (value === null || value === undefined) this.sql.run(`DELETE FROM ${META_TABLE} WHERE name = ?`, name);
    else this.sql.run(`INSERT INTO ${META_TABLE} (name, value) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value`, name, JSON.stringify(value));
  }

  async getJson(ns, key) {
    if (!this.tableExists(ns)) return undefined;
    const row = this.sql.get(`SELECT doc FROM ${this.tableName(ns)} WHERE id = ?`, key);
    return row ? row.doc : undefined;
  }

  async putNew(ns, key, json) {
    this.ensureTable(ns);
    try {
      this.sql.run(`INSERT INTO ${this.tableName(ns)} (id, doc) VALUES (?, ?)`, key, json);
      return true;
    } catch (error) {
      if (/UNIQUE constraint failed: .*\.id$/.test(error.message)) return false;
      throw error;
    }
  }

  async put(ns, key, json) {
    this.ensureTable(ns);
    this.sql.run(`UPDATE ${this.tableName(ns)} SET doc = ? WHERE id = ?`, json, key);
  }

  async del(ns, key) {
    if (!this.tableExists(ns)) return false;
    return this.sql.run(`DELETE FROM ${this.tableName(ns)} WHERE id = ?`, key).changes > 0;
  }

  async countNs(ns) {
    if (!this.tableExists(ns)) return 0;
    return Number(this.sql.get(`SELECT count(*) AS n FROM ${this.tableName(ns)}`).n);
  }

  async *scan(ns) {
    if (!this.tableExists(ns)) return;
    const batch = this.config.batchSize;
    let last = 0;
    for (;;) {
      const rows = this.sql.all(`SELECT rid, id, doc FROM ${this.tableName(ns)} WHERE rid > ? ORDER BY rid LIMIT ?`, last, batch);
      for (const row of rows) yield [row.id, row.doc];
      if (rows.length < batch) return;
      last = rows[rows.length - 1].rid;
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => setImmediate(resolve));
    }
  }
}

module.exports = { SQLiteAdapter, quoteIdent, META_TABLE };
