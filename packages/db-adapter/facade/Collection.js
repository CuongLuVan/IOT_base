'use strict';

const { FindCursor, AggregationCursor } = require('./Cursor');
const { compileFilter, equalityFields } = require('../core/QueryMatcher');
const { applyUpdate, validateUpdate, validateReplacement } = require('../core/UpdateApplier');
const { compileProjection } = require('../core/projection');
const { normalizeSort } = require('../core/sort');
const { serialize, idKey } = require('../core/Serializer');
const { setPath, splitPath, collectPathValues } = require('../core/paths');
const { isPlainObject, valuesEqual, compareValues, cloneValue, ObjectId } = require('../core/types');
const { normalizeIndexKeys, defaultIndexName } = require('../adapters/indexes');
const {
  MongoServerError, MongoInvalidArgumentError, MongoBulkWriteError, NotSupportedError,
} = require('../errors');

const MAX_DOCUMENT_BYTES = 16 * 1024 * 1024;

function checkOptions(options = {}) {
  if (options.session) throw new NotSupportedError('Sessions / transactions are not supported by db-adapter (embedded engines)');
  if (options.collation) throw new NotSupportedError('Collation is not supported by db-adapter');
  if (options.arrayFilters) throw new NotSupportedError('arrayFilters is not supported by db-adapter');
  if (options.let) throw new NotSupportedError('Option let is not supported by db-adapter');
}

function prepareInsert(document) {
  if (!isPlainObject(document)) throw new MongoInvalidArgumentError('Document must be a valid JavaScript object');
  // Like the driver, a missing _id is generated and set on the caller's object.
  if (document._id === undefined) document._id = new ObjectId();
  const key = idKey(document._id);
  const json = serialize(document);
  if (json.length > MAX_DOCUMENT_BYTES) {
    throw new MongoServerError(`object to insert too large. size in bytes: ${json.length}, max size: ${MAX_DOCUMENT_BYTES}`, 2, 'BadValue');
  }
  return { key, json, document };
}

function withIdFirst(document, id) {
  const result = { _id: id };
  for (const key of Object.keys(document)) if (key !== '_id') result[key] = document[key];
  return result;
}

function immutableId() {
  return new MongoServerError("Performing an update on the path '_id' would modify the immutable field '_id'", 66, 'ImmutableField');
}

/** MongoDB Native Driver compatible Collection over a storage adapter. */
class Collection {
  constructor(db, name) {
    if (typeof name !== 'string' || !name || name.includes('\u0000') || name.startsWith('system.') || name.startsWith('$')) {
      throw new MongoInvalidArgumentError(`Invalid collection name "${name}"`);
    }
    this.db = db;
    this.client = db.client;
    this.collectionName = name;
  }

  get dbName() {
    return this.db.databaseName;
  }

  get namespace() {
    return `${this.dbName}.${this.collectionName}`;
  }

  async storage() {
    const adapter = await this.client.ensureConnected();
    return { adapter, ns: { db: this.dbName, collection: this.collectionName, name: this.namespace } };
  }

  // ---- reads --------------------------------------------------------------------------

  find(filter = {}, options = {}) {
    checkOptions(options);
    return new FindCursor(this, filter, options);
  }

  async findOne(filter = {}, options = {}) {
    checkOptions(options);
    const cursor = new FindCursor(this, filter, { ...options, limit: 1 });
    try {
      return await cursor.next();
    } finally {
      await cursor.close();
    }
  }

  aggregate(pipeline = [], options = {}) {
    checkOptions(options);
    return new AggregationCursor(this, pipeline, options);
  }

  async countDocuments(filter = {}, options = {}) {
    checkOptions(options);
    const cursor = new FindCursor(this, filter, { skip: options.skip, limit: options.limit, maxTimeMS: options.maxTimeMS, projection: { _id: 1 } });
    let count = 0;
    // eslint-disable-next-line no-unused-vars
    for await (const _ of cursor) count++;
    return count;
  }

  async estimatedDocumentCount() {
    const { adapter, ns } = await this.storage();
    return adapter.count(ns);
  }

  async distinct(key, filter = {}, options = {}) {
    checkOptions(options);
    const parts = splitPath(key);
    const values = [];
    const seen = new Set();
    const add = (value) => {
      if (value === undefined) return;
      const mark = serialize({ v: value });
      if (seen.has(mark)) return;
      seen.add(mark);
      values.push(value);
    };
    for await (const document of new FindCursor(this, filter, { maxTimeMS: options.maxTimeMS })) {
      for (const value of collectPathValues(document, parts)) {
        if (Array.isArray(value)) value.forEach(add);
        else add(value);
      }
    }
    return values.sort(compareValues);
  }

  // ---- inserts ------------------------------------------------------------------------

  async insertOne(document, options = {}) {
    checkOptions(options);
    const entry = prepareInsert(document);
    const { adapter, ns } = await this.storage();
    const result = await adapter.runWrite(() => adapter.insert(ns, [entry], { ordered: true }));
    if (result.errors.length) throw result.errors[0].error;
    return { acknowledged: true, insertedId: document._id };
  }

  async insertMany(documents, options = {}) {
    checkOptions(options);
    if (!Array.isArray(documents)) throw new MongoInvalidArgumentError('Argument "docs" must be an array of documents');
    if (documents.length === 0) throw new MongoInvalidArgumentError('Invalid BulkOperation, Batch cannot be empty');
    const ordered = options.ordered !== false;
    const entries = documents.map(prepareInsert);
    const { adapter, ns } = await this.storage();
    const result = await adapter.runWrite(() => adapter.insert(ns, entries, { ordered }));
    const insertedIds = {};
    for (const index of result.inserted) insertedIds[index] = documents[index]._id;
    if (result.errors.length) {
      const writeErrors = result.errors.map(({ index, error }) => ({
        index, code: error.code, errmsg: error.message, keyPattern: error.keyPattern, keyValue: error.keyValue, op: documents[index],
      }));
      throw new MongoBulkWriteError(writeErrors, {
        insertedCount: result.inserted.length, insertedIds, matchedCount: 0, modifiedCount: 0, deletedCount: 0, upsertedCount: 0, upsertedIds: {},
      }, { driver: adapter.name, operation: 'insertMany', collection: this.namespace });
    }
    return { acknowledged: true, insertedCount: result.inserted.length, insertedIds };
  }

  // ---- updates ------------------------------------------------------------------------

  /** Matching storage keys (whole snapshot when many, so updates do not disturb the scan). */
  async matchingKeys(adapter, ns, filter, { many, sort }) {
    const match = compileFilter(filter);
    const sortFields = normalizeSort(sort);
    if (!sortFields.length) {
      const selection = adapter.select(ns, { filter, match, sortFields: null });
      const keys = [];
      for await (const entry of selection.iterable) {
        keys.push(entry.key);
        if (!many) break;
      }
      return keys;
    }
    // Sorted single document (findOneAndX with sort): read it, then locate its key.
    const cursor = new FindCursor(this, filter, { sort, limit: 1 });
    const document = await cursor.next();
    await cursor.close();
    return document ? [idKey(document._id)] : [];
  }

  async updateDocuments(filter, update, options, { many, replacement = false, returnDocument, sort, projection }) {
    checkOptions(options);
    if (replacement) validateReplacement(update);
    else validateUpdate(update);
    const match = compileFilter(filter);
    const project = compileProjection(projection);
    const { adapter, ns } = await this.storage();
    return adapter.runWrite(async () => {
      let matchedCount = 0;
      let modifiedCount = 0;
      let before = null;
      let after = null;
      const keys = await this.matchingKeys(adapter, ns, filter, { many, sort });
      for (const key of keys) {
        // eslint-disable-next-line no-await-in-loop
        const current = await adapter.get(ns, key);
        if (!current || !match(current)) continue;
        matchedCount++;
        let next;
        let modified;
        if (replacement) {
          if (update._id !== undefined && !valuesEqual(update._id, current._id)) throw immutableId();
          next = withIdFirst(cloneValue(update), current._id);
          modified = serialize(next) !== serialize(current);
        } else {
          ({ document: next, modified } = applyUpdate(current, update));
          if (!valuesEqual(next._id, current._id)) throw immutableId();
        }
        if (modified) {
          const json = serialize(next);
          // eslint-disable-next-line no-await-in-loop
          await adapter.replace(ns, key, next, json);
          modifiedCount++;
        }
        if (!before) {
          before = current;
          after = next;
        }
        if (!many) break;
      }
      let upsertedId = null;
      if (matchedCount === 0 && options.upsert) {
        let document;
        if (replacement) {
          document = cloneValue(update);
          const seeded = equalityFields(filter).find((field) => field.path === '_id');
          if (document._id === undefined && seeded) document._id = cloneValue(seeded.value);
        } else {
          document = {};
          for (const field of equalityFields(filter)) {
            if (!isPlainObject(field.value) || !Object.keys(field.value).some((name) => name.startsWith('$'))) {
              setPath(document, field.path, cloneValue(field.value));
            }
          }
          ({ document } = applyUpdate(document, update, { isInsert: true }));
        }
        if (document._id === undefined) document._id = new ObjectId();
        document = withIdFirst(document, document._id);
        const entry = prepareInsert(document);
        const result = await adapter.insert(ns, [entry], { ordered: true });
        if (result.errors.length) throw result.errors[0].error;
        upsertedId = document._id;
        after = document;
      }
      const shape = (document) => (document && project ? project(document) : document);
      return {
        acknowledged: true,
        matchedCount,
        modifiedCount,
        upsertedCount: upsertedId === null ? 0 : 1,
        upsertedId,
        value: returnDocument === 'after' ? shape(after) : shape(before),
        updatedExisting: matchedCount > 0,
      };
    });
  }

  static updateResult(result) {
    return {
      acknowledged: true,
      modifiedCount: result.modifiedCount,
      upsertedId: result.upsertedId,
      upsertedCount: result.upsertedCount,
      matchedCount: result.matchedCount,
    };
  }

  async updateOne(filter, update, options = {}) {
    return Collection.updateResult(await this.updateDocuments(filter, update, options, { many: false }));
  }

  async updateMany(filter, update, options = {}) {
    return Collection.updateResult(await this.updateDocuments(filter, update, options, { many: true }));
  }

  async replaceOne(filter, replacement, options = {}) {
    return Collection.updateResult(await this.updateDocuments(filter, replacement, options, { many: false, replacement: true }));
  }

  static findAndModifyResult(result, options, removed) {
    if (!options.includeResultMetadata) return result.value === undefined ? null : result.value;
    return {
      lastErrorObject: removed
        ? { n: result.value ? 1 : 0 }
        : { n: result.matchedCount || result.upsertedCount, updatedExisting: result.updatedExisting, ...(result.upsertedId !== null ? { upserted: result.upsertedId } : {}) },
      value: result.value === undefined ? null : result.value,
      ok: 1,
    };
  }

  async findOneAndUpdate(filter, update, options = {}) {
    const result = await this.updateDocuments(filter, update, options, {
      many: false, sort: options.sort, projection: options.projection, returnDocument: options.returnDocument === 'after' ? 'after' : 'before',
    });
    return Collection.findAndModifyResult(result, options, false);
  }

  async findOneAndReplace(filter, replacement, options = {}) {
    const result = await this.updateDocuments(filter, replacement, options, {
      many: false, replacement: true, sort: options.sort, projection: options.projection, returnDocument: options.returnDocument === 'after' ? 'after' : 'before',
    });
    return Collection.findAndModifyResult(result, options, false);
  }

  // ---- deletes ------------------------------------------------------------------------

  async deleteDocuments(filter, options, { many, sort, projection }) {
    checkOptions(options);
    const match = compileFilter(filter);
    const project = compileProjection(projection);
    const { adapter, ns } = await this.storage();
    return adapter.runWrite(async () => {
      let deletedCount = 0;
      let value = null;
      const keys = await this.matchingKeys(adapter, ns, filter, { many, sort });
      for (const key of keys) {
        // eslint-disable-next-line no-await-in-loop
        const current = await adapter.get(ns, key);
        if (!current || !match(current)) continue;
        // eslint-disable-next-line no-await-in-loop
        if (await adapter.remove(ns, key)) {
          deletedCount++;
          if (!value) value = project ? project(current) : current;
        }
        if (!many) break;
      }
      return { deletedCount, value };
    });
  }

  async deleteOne(filter = {}, options = {}) {
    const { deletedCount } = await this.deleteDocuments(filter, options, { many: false });
    return { acknowledged: true, deletedCount };
  }

  async deleteMany(filter = {}, options = {}) {
    const { deletedCount } = await this.deleteDocuments(filter, options, { many: true });
    return { acknowledged: true, deletedCount };
  }

  async findOneAndDelete(filter, options = {}) {
    const result = await this.deleteDocuments(filter, options, { many: false, sort: options.sort, projection: options.projection });
    return Collection.findAndModifyResult(result, options, true);
  }

  // ---- bulk ---------------------------------------------------------------------------

  async bulkWrite(operations, options = {}) {
    checkOptions(options);
    if (!Array.isArray(operations) || operations.length === 0) throw new MongoInvalidArgumentError('Invalid BulkOperation, Batch cannot be empty');
    const ordered = options.ordered !== false;
    const result = {
      insertedCount: 0, matchedCount: 0, modifiedCount: 0, deletedCount: 0, upsertedCount: 0, insertedIds: {}, upsertedIds: {},
    };
    const writeErrors = [];
    for (let index = 0; index < operations.length; index++) {
      const operation = operations[index];
      const type = Object.keys(operation || {})[0];
      const spec = operation && operation[type];
      try {
        switch (type) {
          case 'insertOne': {
            const document = spec.document || spec;
            // eslint-disable-next-line no-await-in-loop
            await this.insertOne(document);
            result.insertedCount++;
            result.insertedIds[index] = document._id;
            break;
          }
          case 'updateOne':
          case 'updateMany':
          case 'replaceOne': {
            const replacement = type === 'replaceOne';
            // eslint-disable-next-line no-await-in-loop
            const outcome = await this.updateDocuments(spec.filter, replacement ? spec.replacement : spec.update, { upsert: spec.upsert, collation: spec.collation, arrayFilters: spec.arrayFilters }, { many: type === 'updateMany', replacement });
            result.matchedCount += outcome.matchedCount;
            result.modifiedCount += outcome.modifiedCount;
            if (outcome.upsertedId !== null) {
              result.upsertedCount++;
              result.upsertedIds[index] = outcome.upsertedId;
            }
            break;
          }
          case 'deleteOne':
          case 'deleteMany': {
            // eslint-disable-next-line no-await-in-loop
            const outcome = await this.deleteDocuments(spec.filter, { collation: spec.collation }, { many: type === 'deleteMany' });
            result.deletedCount += outcome.deletedCount;
            break;
          }
          default:
            throw new MongoInvalidArgumentError(`Invalid bulkWrite operation: ${type}`);
        }
      } catch (error) {
        if (!(error instanceof MongoServerError)) throw error;
        writeErrors.push({ index, code: error.code, errmsg: error.message, keyPattern: error.keyPattern, keyValue: error.keyValue, op: operation });
        if (ordered) break;
      }
    }
    if (writeErrors.length) throw new MongoBulkWriteError(writeErrors, result, { operation: 'bulkWrite', collection: this.namespace });
    return { acknowledged: true, ...result };
  }

  // ---- indexes ------------------------------------------------------------------------

  async createIndex(keys, options = {}) {
    const { adapter, ns } = await this.storage();
    return adapter.createIndex(ns, keys, options);
  }

  async createIndexes(specs) {
    const names = [];
    for (const spec of specs) {
      const { key, ...options } = spec;
      // eslint-disable-next-line no-await-in-loop
      names.push(await this.createIndex(key, options));
    }
    return names;
  }

  async dropIndex(nameOrKeys) {
    const { adapter, ns } = await this.storage();
    const name = typeof nameOrKeys === 'string' ? nameOrKeys : defaultIndexName(normalizeIndexKeys(nameOrKeys));
    if (name === '_id_') throw new MongoServerError('cannot drop _id index', 72, 'InvalidOptions');
    const nIndexesWas = (await adapter.listIndexes(ns)).length;
    await adapter.dropIndex(ns, name);
    return { nIndexesWas, ok: 1 };
  }

  async dropIndexes() {
    const { adapter, ns } = await this.storage();
    for (const index of await adapter.listIndexes(ns)) {
      // eslint-disable-next-line no-await-in-loop
      if (index.name !== '_id_') await adapter.dropIndex(ns, index.name);
    }
    return true;
  }

  listIndexes() {
    const collection = this;
    return {
      async toArray() {
        const { adapter, ns } = await collection.storage();
        return adapter.listIndexes(ns);
      },
      async *[Symbol.asyncIterator]() {
        yield* await this.toArray();
      },
    };
  }

  async indexes() {
    return this.listIndexes().toArray();
  }

  async indexExists(names) {
    const existing = (await this.indexes()).map((index) => index.name);
    return [].concat(names).every((name) => existing.includes(name));
  }

  async drop() {
    const { adapter, ns } = await this.storage();
    return adapter.runWrite(() => adapter.dropCollection(ns));
  }

  // ---- not supported ------------------------------------------------------------------

  watch() {
    throw new NotSupportedError('Change streams are not supported by db-adapter');
  }

  rename() {
    throw new NotSupportedError('Collection.rename() is not supported by db-adapter');
  }

  initializeOrderedBulkOp() {
    throw new NotSupportedError('initializeOrderedBulkOp() is not supported by db-adapter; use bulkWrite()');
  }

  initializeUnorderedBulkOp() {
    throw new NotSupportedError('initializeUnorderedBulkOp() is not supported by db-adapter; use bulkWrite()');
  }
}

module.exports = { Collection };
