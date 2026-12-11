'use strict';

const { BaseAdapter, idKeysOf } = require('./BaseAdapter');
const { deserialize } = require('../core/Serializer');
const { duplicateKey, MongoServerError } = require('../errors');
const { defaultIndexName, idIndex, normalizeIndexKeys } = require('./indexes');

/**
 * Generic adapter over an ordered or unordered key-value store. Filters, sort and
 * aggregation run in JavaScript (core/*) over a batched scan of the collection.
 *
 * Subclasses implement the store primitives:
 *   open() / shut()
 *   getJson(ns, key)            -> string | undefined
 *   putNew(ns, key, json)       -> true, or false when the key exists (atomic)
 *   put(ns, key, json)
 *   del(ns, key)                -> boolean
 *   scan(ns)                    -> async iterable of [key, json]
 *   countNs(ns)                 -> number
 *   dropNs(ns)
 *   getMeta(name) / putMeta(name, value)   (JSON-serializable values)
 */
class KvAdapter extends BaseAdapter {
  async connect() {
    await this.open();
  }

  async close() {
    await this.shut();
  }

  async registry(db) {
    return (await this.getMeta(`collections:${db}`)) || [];
  }

  async register(ns) {
    const list = await this.registry(ns.db);
    if (!list.includes(ns.collection)) {
      list.push(ns.collection);
      await this.putMeta(`collections:${ns.db}`, list);
    }
  }

  async listCollections(db) {
    return this.registry(db);
  }

  async dropCollection(ns) {
    const list = await this.registry(ns.db);
    const existed = list.includes(ns.collection);
    await this.dropNs(ns);
    await this.putMeta(`indexes:${ns.name}`, null);
    if (existed) await this.putMeta(`collections:${ns.db}`, list.filter((name) => name !== ns.collection));
    return existed;
  }

  async dropDatabase(db) {
    for (const collection of await this.registry(db)) {
      await this.dropCollection({ db, collection, name: `${db}.${collection}` });
    }
    return true;
  }

  async insert(ns, entries, { ordered = true } = {}) {
    await this.register(ns);
    const inserted = [];
    const errors = [];
    for (let index = 0; index < entries.length; index++) {
      const entry = entries[index];
      // eslint-disable-next-line no-await-in-loop
      if (await this.putNew(ns, entry.key, entry.json)) {
        inserted.push(index);
        continue;
      }
      errors.push({ index, error: duplicateKey(ns.name, '_id_', { _id: entry.document._id }, { driver: this.name, collection: ns.name }) });
      if (ordered) break;
    }
    return { inserted, errors };
  }

  async get(ns, key) {
    const json = await this.getJson(ns, key);
    return json === undefined ? undefined : deserialize(json);
  }

  async replace(ns, key, document, json) {
    await this.put(ns, key, json);
  }

  async remove(ns, key) {
    return this.del(ns, key);
  }

  async count(ns) {
    return this.countNs(ns);
  }

  /** query: { filter, match } -> documents with their key, natural (key) order. */
  select(ns, query) {
    const keys = idKeysOf(query.filter);
    const self = this;
    async function* byKeys() {
      for (const key of keys) {
        const json = await self.getJson(ns, key);
        if (json === undefined) continue;
        const document = deserialize(json);
        if (query.match(document)) yield { key, document };
      }
    }
    async function* byScan() {
      for await (const [key, json] of self.scan(ns)) {
        const document = deserialize(json);
        if (query.match(document)) yield { key, document };
      }
    }
    return { iterable: keys ? byKeys() : byScan(), sorted: false };
  }

  async createIndex(ns, keys, options = {}) {
    this.checkIndexOptions(options);
    this.unsupportedUnique(options);
    const normalized = normalizeIndexKeys(keys);
    const name = options.name || defaultIndexName(normalized);
    if (name === '_id_') return name;
    const list = (await this.getMeta(`indexes:${ns.name}`)) || [];
    if (!list.some((index) => index.name === name)) {
      list.push({ v: 2, key: normalized, name, ...(options.sparse ? { sparse: true } : {}) });
      await this.putMeta(`indexes:${ns.name}`, list);
    }
    await this.register(ns);
    return name;
  }

  async dropIndex(ns, name) {
    const list = (await this.getMeta(`indexes:${ns.name}`)) || [];
    const kept = list.filter((index) => index.name !== name);
    if (kept.length === list.length) {
      throw new MongoServerError(`index not found with name [${name}]`, 27, 'IndexNotFound');
    }
    await this.putMeta(`indexes:${ns.name}`, kept);
  }

  async listIndexes(ns) {
    const list = (await this.getMeta(`indexes:${ns.name}`)) || [];
    return [idIndex()].concat(list);
  }
}

module.exports = { KvAdapter };
