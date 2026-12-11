'use strict';

const fs = require('fs');
const path = require('path');
const { loadOptional } = require('../core/load');
const { DriverUnavailableError } = require('../errors');

/**
 * Thin wrapper over the built-in node:sqlite module (Node.js >= 22.13, no native build:
 * the best choice on ARM) with better-sqlite3 as fallback for older Node.js versions.
 *
 * Both are synchronous. Statements are short (index lookups, one row writes); long scans
 * are read in batches by the caller, which yields to the event loop between batches.
 */
function loadNodeSqlite() {
  try {
    // Silence the one-time ExperimentalWarning of node:sqlite.
    const emit = process.emitWarning;
    process.emitWarning = (warning, ...rest) => {
      const text = typeof warning === 'string' ? warning : warning && warning.message;
      if (/SQLite is an experimental feature/i.test(String(text))) return;
      emit.call(process, warning, ...rest);
    };
    try {
      // eslint-disable-next-line global-require
      return require('node:sqlite');
    } finally {
      process.emitWarning = emit;
    }
  } catch (_) {
    return null;
  }
}

function normalizeParam(value) {
  if (value === undefined) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  return value;
}

const params = (list) => list.map(normalizeParam);

class SqliteConnection {
  constructor(file, options) {
    this.file = file;
    this.options = options;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const nodeSqlite = loadNodeSqlite();
    if (nodeSqlite && nodeSqlite.DatabaseSync && typeof nodeSqlite.StatementSync.prototype.iterate === 'function') {
      this.kind = 'node:sqlite';
      this.db = new nodeSqlite.DatabaseSync(file);
    } else {
      let Database;
      try {
        Database = loadOptional('better-sqlite3', 'node:sqlite cần Node.js >= 22.13');
      } catch (error) {
        throw new DriverUnavailableError(
          `SQLite: cần Node.js >= 22.13 (node:sqlite có sẵn) hoặc cài better-sqlite3. ${error.message}`,
          { cause: error, driver: 'sqlite' },
        );
      }
      this.kind = 'better-sqlite3';
      this.Database = Database;
      this.db = new Database(file);
    }
    this.statements = new Map();
    this.configure(this.db, false);
  }

  configure(db, readonly) {
    const { lockTimeoutMs, cacheKib, synchronous } = this.options;
    const pragmas = [
      `PRAGMA busy_timeout = ${Number(lockTimeoutMs) | 0}`,
      `PRAGMA cache_size = -${Number(cacheKib) | 0}`,
      'PRAGMA temp_store = FILE',
      'PRAGMA mmap_size = 0',
    ];
    if (!readonly) {
      pragmas.unshift('PRAGMA journal_mode = WAL');
      pragmas.push(`PRAGMA synchronous = ${synchronous}`, 'PRAGMA wal_autocheckpoint = 1000', 'PRAGMA foreign_keys = OFF');
    }
    for (const pragma of pragmas) db.exec(pragma);
  }

  exec(sql) {
    this.db.exec(sql);
  }

  prepare(sql) {
    let statement = this.statements.get(sql);
    if (!statement) {
      statement = this.db.prepare(sql);
      if (this.statements.size > 200) this.statements.clear();
      this.statements.set(sql, statement);
    }
    return statement;
  }

  all(sql, ...values) {
    return this.prepare(sql).all(...params(values));
  }

  get(sql, ...values) {
    return this.prepare(sql).get(...params(values));
  }

  run(sql, ...values) {
    return this.prepare(sql).run(...params(values));
  }

  /**
   * Iterator over a query whose statement stays open between batches. With node:sqlite the
   * main connection keeps working meanwhile; better-sqlite3 forbids that, so the stream
   * gets its own read-only connection (closed when the iterator ends).
   */
  stream(sql, values) {
    if (this.kind === 'node:sqlite') {
      const iterator = this.db.prepare(sql).iterate(...params(values));
      return { iterator, close: () => iterator.return && iterator.return() };
    }
    const reader = new this.Database(this.file, { readonly: true });
    this.configure(reader, true);
    const iterator = reader.prepare(sql).iterate(...params(values));
    return {
      iterator,
      close: () => {
        try {
          if (iterator.return) iterator.return();
        } finally {
          reader.close();
        }
      },
    };
  }

  close() {
    this.statements.clear();
    if (this.db) this.db.close();
    this.db = null;
  }
}

module.exports = { SqliteConnection };
