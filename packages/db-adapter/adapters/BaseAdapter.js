'use strict';

const { isPlainObject, toRegExp } = require('../core/types');
const { idKey } = require('../core/Serializer');
const { maxTimeExpired, NotSupportedError } = require('../errors');

/**
 * Storage interface used by the MongoDB-compatible facade (facade/Collection.js).
 *
 * A namespace is { db, collection, name: "db.collection" }. Documents are passed with
 * their storage key (Serializer.idKey(_id)) and their JSON text (Serializer.serialize).
 *
 * Every adapter implements:
 *   connect() close() ping()
 *   listCollections(db) dropCollection(ns) dropDatabase(db)
 *   insert(ns, entries, { ordered })      -> { inserted: [index...], errors: [{ index, error }] }
 *   get(ns, key)                          -> document | undefined
 *   replace(ns, key, document, json)      -> void (may throw duplicate key)
 *   remove(ns, key)                       -> boolean
 *   select(ns, query)                     -> { iterable, sorted }   (documents matching query.match)
 *   count(ns)                             -> number
 *   createIndex(ns, keys, options) dropIndex(ns, name) listIndexes(ns)
 *   runWrite(fn)                          -> serializes writes (and wraps them in a transaction when the engine has one)
 *   capabilities()
 */
class BaseAdapter {
  constructor(config, name) {
    this.config = config;
    this.name = name;
    this.writeQueue = Promise.resolve();
  }

  capabilities() {
    return {
      driver: this.name,
      transactions: false,
      uniqueIndexes: false,
      sqlSort: false,
      multiProcess: false,
      aggregationStages: ['$match', '$project', '$addFields', '$set', '$unset', '$sort', '$skip', '$limit', '$count', '$group', '$unwind', '$replaceRoot', '$replaceWith'],
    };
  }

  async ping() {
    return { ok: 1 };
  }

  /** In-process write lock: one write operation at a time per adapter. */
  runWrite(fn) {
    const run = this.writeQueue.then(() => this.inWriteTransaction(fn));
    this.writeQueue = run.catch(() => {});
    return run;
  }

  // Engines with transactions override this to wrap fn.
  inWriteTransaction(fn) {
    return fn();
  }

  unsupportedUnique(options) {
    if (options && options.unique) {
      throw new NotSupportedError(`Unique indexes are not supported by DB_DRIVER=${this.name}; use sqlite_json1 or mongodb`, { driver: this.name });
    }
  }

  checkIndexOptions(options = {}) {
    if (options.expireAfterSeconds !== undefined) {
      throw new NotSupportedError(`TTL indexes (expireAfterSeconds) are not supported by DB_DRIVER=${this.name}`, { driver: this.name });
    }
    if (options.partialFilterExpression !== undefined) {
      throw new NotSupportedError(`Partial indexes are not supported by DB_DRIVER=${this.name}`, { driver: this.name });
    }
    if (options.collation !== undefined) {
      throw new NotSupportedError(`Index collation is not supported by DB_DRIVER=${this.name}`, { driver: this.name });
    }
  }
}

/** Storage keys of the documents selected by a top-level _id equality / $in, or null. */
function idKeysOf(filter) {
  if (!isPlainObject(filter) || !('_id' in filter)) return null;
  const condition = filter._id;
  const plain = (value) => value !== undefined && !toRegExp(value) && !(isPlainObject(value) && Object.keys(value).some((key) => key.startsWith('$')));
  try {
    if (plain(condition)) return [idKey(condition)];
    if (isPlainObject(condition) && '$eq' in condition && plain(condition.$eq)) return [idKey(condition.$eq)];
    if (isPlainObject(condition) && Array.isArray(condition.$in) && condition.$in.every(plain)) {
      return Array.from(new Set(condition.$in.map(idKey)));
    }
  } catch (_) {
    return null;
  }
  return null;
}

/**
 * Wraps a source of documents: checks the deadline (maxTimeMS) and yields to the event
 * loop every `batchSize` documents so a long scan does not block other requests.
 */
async function* paced(iterable, { deadline, batchSize = 500 }) {
  let count = 0;
  for await (const item of iterable) {
    count++;
    if (count % 64 === 0 && deadline && Date.now() > deadline) throw maxTimeExpired();
    if (count % batchSize === 0) await new Promise((resolve) => setImmediate(resolve));
    yield item;
  }
  if (deadline && Date.now() > deadline) throw maxTimeExpired();
}

module.exports = { BaseAdapter, idKeysOf, paced };
