'use strict';

const { SQLiteAdapter, quoteIdent } = require('./SQLiteAdapter');
const { idKeysOf } = require('./BaseAdapter');
const { deserialize } = require('../core/Serializer');
const {
  Translator, MASK, pathMask, scalarExpression, scalarKind, jsonPath, extract,
} = require('../core/QueryToSql');
const { splitPath, collectPathValues } = require('../core/paths');
const { bsonType, toNumber } = require('../core/types');
const { defaultIndexName, idIndex, normalizeIndexKeys } = require('./indexes');
const { duplicateKey, MongoServerError, NotSupportedError } = require('../errors');

const PATHS_TABLE = '__docdb_paths';

/**
 * DB_DRIVER=sqlite_json1: same storage as DB_DRIVER=sqlite, but filters and sort are
 * pushed down to SQL with the JSON1 functions (json_extract / json_type) and createIndex()
 * creates real expression indexes.
 *
 * For every indexed path (and _id) the adapter records which value types were ever
 * stored there (__docdb_paths.mask). A path that never held an array is queried with
 * plain expressions that use the index; other paths get array guards (see QueryToSql).
 * Each candidate row is checked again by QueryMatcher, so results are exact.
 */
class SQLiteJson1Adapter extends SQLiteAdapter {
  constructor(config) {
    super(config, 'sqlite_json1');
    this.tracked = new Map(); // ns -> Map(path -> mask) (cache, refreshed on every select)
  }

  capabilities() {
    return { ...super.capabilities(), uniqueIndexes: true, sqlSort: true };
  }

  async open() {
    await super.open();
    const json = this.sql.get("SELECT json_extract('{\"a\":1}', '$.a') AS a");
    if (!json || Number(json.a) !== 1) throw new NotSupportedError('This SQLite build has no JSON1 functions; use DB_DRIVER=sqlite');
    this.sql.exec(`CREATE TABLE IF NOT EXISTS ${PATHS_TABLE} (ns TEXT NOT NULL, path TEXT NOT NULL, mask INTEGER NOT NULL, PRIMARY KEY (ns, path))`);
  }

  afterCreateTable(ns) {
    this.sql.run(`INSERT OR IGNORE INTO ${PATHS_TABLE} (ns, path, mask) VALUES (?, '_id', 0)`, ns.name);
  }

  afterDropTable(ns) {
    this.sql.run(`DELETE FROM ${PATHS_TABLE} WHERE ns = ?`, ns.name);
    this.tracked.delete(ns.name);
  }

  loadPaths(ns) {
    const paths = new Map();
    for (const row of this.sql.all(`SELECT path, mask FROM ${PATHS_TABLE} WHERE ns = ?`, ns.name)) paths.set(row.path, Number(row.mask));
    this.tracked.set(ns.name, paths);
    return paths;
  }

  pathsOf(ns) {
    return this.tracked.get(ns.name) || this.loadPaths(ns);
  }

  // Adds the types of `document` to the masks of the tracked paths (inside the write transaction).
  trackDocument(ns, document) {
    const paths = this.pathsOf(ns);
    for (const [path, mask] of paths) {
      const bits = pathMask(document, splitPath(path));
      if ((mask | bits) === mask) continue;
      this.sql.run(`UPDATE ${PATHS_TABLE} SET mask = mask | ? WHERE ns = ? AND path = ?`, bits, ns.name, path);
      paths.set(path, mask | bits);
    }
  }

  async insert(ns, entries, { ordered = true } = {}) {
    this.ensureTable(ns);
    const inserted = [];
    const errors = [];
    for (let index = 0; index < entries.length; index++) {
      const entry = entries[index];
      try {
        this.sql.run(`INSERT INTO ${this.tableName(ns)} (id, doc) VALUES (?, ?)`, entry.key, entry.json);
        this.trackDocument(ns, entry.document);
        inserted.push(index);
      } catch (error) {
        const duplicate = this.duplicateError(ns, error, entry.document);
        if (!duplicate) throw error;
        errors.push({ index, error: duplicate });
        if (ordered) break;
      }
    }
    return { inserted, errors };
  }

  async replace(ns, key, document, json) {
    this.ensureTable(ns);
    try {
      this.sql.run(`UPDATE ${this.tableName(ns)} SET doc = ? WHERE id = ?`, json, key);
    } catch (error) {
      const duplicate = this.duplicateError(ns, error, document);
      if (duplicate) throw duplicate;
      throw error;
    }
    this.trackDocument(ns, document);
  }

  duplicateError(ns, error, document) {
    const message = String(error && error.message);
    if (!/UNIQUE constraint failed/.test(message)) return null;
    if (/\.id$/.test(message)) return duplicateKey(ns.name, '_id_', { _id: document._id }, { driver: this.name, collection: ns.name, cause: error });
    const match = /index '([^']+)'/.exec(message);
    const sqlName = match ? match[1] : '';
    const prefix = `${ns.name}$`;
    const name = sqlName.startsWith(prefix) ? sqlName.slice(prefix.length) : sqlName;
    const definition = (this.indexDefinitions(ns) || []).find((index) => index.name === name);
    const keyValue = {};
    if (definition) {
      for (const path of Object.keys(definition.key)) {
        const values = collectPathValues(document, splitPath(path));
        keyValue[path] = values.length === 1 ? (values[0] === undefined ? null : values[0]) : values;
      }
    }
    return duplicateKey(ns.name, name, keyValue, { driver: this.name, collection: ns.name, cause: error });
  }

  /**
   * True when no row matching `where` holds, on a sort path, a value SQL cannot order like
   * MongoDB: an array on the path (sort uses the min / max element), an embedded document,
   * or a tagged BSON value other than ObjectId / Date (Long, Decimal128, NaN, Binary...).
   * Paths whose recorded type mask is a single scalar kind need no check.
   */
  sqlOrderIsExact(ns, where, fields, paths) {
    const risky = [];
    for (const field of fields) {
      if (scalarKind(paths.get(field.path))) continue;
      const { parts } = field;
      for (let length = 1; length < parts.length; length++) {
        risky.push(`json_type(doc, ${jsonPath(parts.slice(0, length))}) = 'array'`);
      }
      risky.push(`json_type(doc, ${jsonPath(parts)}) = 'array'`);
      risky.push(`(json_type(doc, ${jsonPath(parts)}) = 'object' AND json_type(doc, ${jsonPath(parts, '$oid')}) IS NULL`
        + ` AND json_type(doc, ${jsonPath(parts, '$date')}) IS NULL)`);
    }
    if (risky.length === 0) return true;
    const row = this.sql.get(
      `SELECT 1 AS hit FROM ${this.tableName(ns)} WHERE (${where.sql}) AND (${risky.join(' OR ')}) LIMIT 1`,
      ...where.params,
    );
    return !row;
  }

  indexDefinitions(ns) {
    const row = this.sql.get("SELECT value FROM __docdb_meta WHERE name = ?", `indexes:${ns.name}`);
    return row ? JSON.parse(row.value) : [];
  }

  select(ns, query) {
    if (idKeysOf(query.filter)) return super.select(ns, query);
    if (!this.tableExists(ns)) return { iterable: (async function* empty() {})(), sorted: true };
    const paths = this.loadPaths(ns);
    const translator = new Translator((path) => (paths.has(path) ? { mask: paths.get(path) } : null));
    const where = translator.filter(query.filter);
    let order = null;
    if (query.sortFields && query.sortFields.length) order = translator.orderBy(query.sortFields);
    // ORDER BY is used only when SQL orders every matching row exactly like MongoDB;
    // otherwise the documents are sorted in JS (like the other engines).
    if (order && !this.sqlOrderIsExact(ns, where, query.sortFields, paths)) order = null;
    if (query.sortFields && query.sortFields.length && !order) return super.select(ns, query);
    const sql = `SELECT id, doc FROM ${this.tableName(ns)} WHERE ${where.sql}${order ? ` ORDER BY ${order.join(', ')}, rid ASC` : ' ORDER BY rid'}`;
    if (this.config.debug) console.debug('[db-adapter] sqlite_json1:', sql, where.params.length ? '(params bound)' : '');
    const self = this;
    const sortFields = order ? query.sortFields : null;
    async function* rows() {
      const stream = self.sql.stream(sql, where.params);
      try {
        let count = 0;
        for (;;) {
          const next = stream.iterator.next();
          if (next.done) return;
          const document = deserialize(next.value.doc);
          if (!query.match(document)) continue;
          if (sortFields) checkSortable(document, sortFields);
          yield { key: next.value.id, document };
          if (++count % self.config.batchSize === 0) {
            // eslint-disable-next-line no-await-in-loop
            await new Promise((resolve) => setImmediate(resolve));
          }
        }
      } finally {
        stream.close();
      }
    }
    return { iterable: rows(), sorted: Boolean(order) };
  }

  async createIndex(ns, keys, options = {}) {
    this.checkIndexOptions(options);
    const normalized = normalizeIndexKeys(keys);
    const name = options.name || defaultIndexName(normalized);
    if (name === '_id_') return name;
    if (options.unique && options.sparse) {
      throw new NotSupportedError('Sparse unique indexes are not supported by DB_DRIVER=sqlite_json1', { driver: this.name });
    }
    const existing = this.indexDefinitions(ns).find((index) => index.name === name);
    if (existing) {
      const same = JSON.stringify(existing.key) === JSON.stringify(normalized) && Boolean(existing.unique) === Boolean(options.unique);
      if (!same) throw new MongoServerError(`An existing index has the same name as the requested index: ${name}`, 86, 'IndexKeySpecsConflict');
      return name;
    }
    const pathsList = Object.keys(normalized).map((path) => splitPath(path));
    if (!pathsList.every((parts) => jsonPath(parts))) {
      throw new NotSupportedError(`Index on ${Object.keys(normalized).join(', ')}: field names with quotes or numeric parts are not supported by sqlite_json1`);
    }
    this.ensureTable(ns);
    await this.runWrite(async () => {
      // Record the types of the indexed paths (one scan of the collection).
      const masks = new Map();
      for (const path of Object.keys(normalized)) masks.set(path, this.pathsOf(ns).get(path));
      const unknown = Array.from(masks.keys()).filter((path) => masks.get(path) === undefined);
      if (unknown.length) {
        const computed = new Map(unknown.map((path) => [path, 0]));
        for await (const [, json] of this.scan(ns)) {
          const document = deserialize(json);
          for (const path of unknown) computed.set(path, computed.get(path) | pathMask(document, splitPath(path)));
        }
        for (const [path, mask] of computed) {
          this.sql.run(`INSERT INTO ${PATHS_TABLE} (ns, path, mask) VALUES (?, ?, ?) ON CONFLICT(ns, path) DO UPDATE SET mask = mask | excluded.mask`, ns.name, path, mask);
          masks.set(path, mask);
        }
        this.loadPaths(ns);
      }
      const columns = Object.entries(normalized).map(([path, direction]) => {
        const parts = splitPath(path);
        const expression = options.unique ? `json_quote(${extract(parts)})` : scalarExpression(parts, masks.get(path));
        return `${expression}${direction === -1 ? ' DESC' : ''}`;
      });
      const sqlName = quoteIdent(`${ns.name}$${name}`);
      try {
        this.sql.exec(`CREATE ${options.unique ? 'UNIQUE ' : ''}INDEX IF NOT EXISTS ${sqlName} ON ${this.tableName(ns)} (${columns.join(', ')})`);
      } catch (error) {
        if (/UNIQUE constraint failed/.test(error.message)) {
          throw new MongoServerError(`Index build failed: E11000 duplicate key error collection: ${ns.name} index: ${name}`, 11000, undefined, { cause: error });
        }
        throw error;
      }
      const list = this.indexDefinitions(ns);
      list.push({ v: 2, key: normalized, name, ...(options.unique ? { unique: true } : {}), ...(options.sparse ? { sparse: true } : {}) });
      await this.putMeta(`indexes:${ns.name}`, list);
    });
    return name;
  }

  async dropIndex(ns, name) {
    const list = this.indexDefinitions(ns);
    if (!list.some((index) => index.name === name)) throw new MongoServerError(`index not found with name [${name}]`, 27, 'IndexNotFound');
    this.sql.exec(`DROP INDEX IF EXISTS ${quoteIdent(`${ns.name}$${name}`)}`);
    await this.putMeta(`indexes:${ns.name}`, list.filter((index) => index.name !== name));
  }

  async listIndexes(ns) {
    return [idIndex()].concat(this.indexDefinitions(ns));
  }
}

/**
 * SQL ORDER BY orders scalars exactly like MongoDB (null < numbers < strings < ObjectId
 * < booleans < dates) but not arrays, embedded documents and some BSON types. Such a
 * document in a sorted result is an error, never a silently wrong order.
 */
function checkSortable(document, fields) {
  for (const field of fields) {
    const values = collectPathValues(document, field.parts);
    const value = values.length === 1 ? values[0] : values;
    const type = bsonType(value);
    const throughArray = (pathMask(document, field.parts) & MASK.ARRAY) !== 0;
    const ok = !throughArray && values.length === 1 && (
      type === 'null' || type === 'string' || type === 'bool' || type === 'date' || type === 'objectId'
      || (type === 'number' && typeof value === 'number' && Number.isFinite(value))
      || (type === 'number' && Number.isFinite(toNumber(value)) && Math.abs(toNumber(value)) <= Number.MAX_SAFE_INTEGER && value._bsontype !== 'Decimal128')
    );
    if (!ok) {
      throw new NotSupportedError(
        `sqlite_json1 cannot sort on "${field.path}" holding ${values.length === 1 ? bsonType(value) : 'an array path'} (document _id ${JSON.stringify(document._id)}); use DB_DRIVER=sqlite or remove the sort`,
        { driver: 'sqlite_json1' },
      );
    }
  }
}

module.exports = { SQLiteJson1Adapter };
