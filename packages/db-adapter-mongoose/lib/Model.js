'use strict';

const { EventEmitter } = require('events');
const { requireCore } = require('./core');
const { Query, callbackify, mongoose5Error, parseSpec } = require('./Query');
const {
  buildDocument, validateDocument, getIn, defaultValue, hasDefault, minimize,
} = require('./cast');
const { notSupported } = require('./errors');

const { cloneValue, valuesEqual, isPlainObject } = requireCore('core/types');
const { serialize } = requireCore('core/Serializer');
const { splitPath } = requireCore('core/paths');

const STATE = Symbol('mongooseDocumentState');

function storageOrder(document) {
  if (!('_id' in document)) return document;
  const result = { _id: document._id };
  for (const key of Object.keys(document)) if (key !== '_id') result[key] = document[key];
  return result;
}

function plain(document) {
  const result = {};
  for (const key of Object.keys(document)) result[key] = cloneValue(document[key]);
  return result;
}

// Own data properties (they shadow the prototype accessors id / isNew / errors like Mongoose paths do).
function assignData(target, data) {
  for (const key of Object.keys(data)) {
    Object.defineProperty(target, key, { value: data[key], enumerable: true, writable: true, configurable: true });
  }
}

function lastCallback(args) {
  return typeof args[args.length - 1] === 'function' ? args.pop() : undefined;
}

/** Instance methods shared by every model (Mongoose 5 Document subset). */
class Document {
  get isNew() {
    return this[STATE].isNew;
  }

  set isNew(value) {
    this[STATE].isNew = Boolean(value);
  }

  get id() {
    return this._id === undefined || this._id === null ? null : String(this._id);
  }

  get errors() {
    return this[STATE].errors;
  }

  get(path) {
    return getIn(this, splitPath(path));
  }

  set(path, value) {
    if (isPlainObject(path)) {
      Object.keys(path).forEach((key) => this.set(key, path[key]));
      return this;
    }
    const { document, castErrors } = buildDocument(this.constructor.schema, { [path]: value }, { applyDefaults: false });
    if (castErrors.length) this[STATE].castErrors.push(...castErrors);
    const parts = splitPath(path);
    let target = this;
    for (let index = 0; index < parts.length - 1; index++) {
      if (!isPlainObject(target[parts[index]])) target[parts[index]] = {};
      target = target[parts[index]];
    }
    assignData(target, { [parts[parts.length - 1]]: getIn(document, parts) === undefined ? value : getIn(document, parts) });
    return this;
  }

  markModified() {
    return this;
  }

  isModified(path) {
    const snapshot = this[STATE].snapshot;
    if (!snapshot) return true;
    if (!path) return serialize(plain(this)) !== snapshot;
    const before = getIn(JSON.parse(snapshot), splitPath(path));
    const now = getIn(JSON.parse(serialize(plain(this))), splitPath(path));
    return JSON.stringify(before) !== JSON.stringify(now);
  }

  toObject(options = {}) {
    if (options.transform || options.virtuals || options.getters) throw notSupported('toObject() transform / virtuals / getters');
    const result = plain(this);
    const versionKey = this.constructor.schema.options.versionKey;
    if (options.versionKey === false && versionKey) delete result[versionKey];
    if (options.minimize !== false && this.constructor.schema.options.minimize !== false) minimize(result);
    return result;
  }

  toJSON(options) {
    return this.toObject(options);
  }

  equals(other) {
    return Boolean(other) && valuesEqual(this._id, other._id);
  }

  validate(pathsOrCallback, maybeCallback) {
    const callback = typeof pathsOrCallback === 'function' ? pathsOrCallback : maybeCallback;
    const model = this.constructor;
    const promise = validateDocument(model.schema, plain(this), model.modelName, this[STATE].castErrors);
    if (callback) return callbackify(promise, callback);
    return promise;
  }

  save(...args) {
    const callback = lastCallback(args);
    const model = this.constructor;
    const promise = (async () => {
      await validateDocument(model.schema, plain(this), model.modelName, this[STATE].castErrors);
      const collection = await model.$collection('save');
      const { timestampPaths } = model.schema;
      const now = new Date();
      if (this.isNew) {
        if (timestampPaths && timestampPaths.createdAt && this[timestampPaths.createdAt] === undefined) this[timestampPaths.createdAt] = now;
        if (timestampPaths && timestampPaths.updatedAt) this[timestampPaths.updatedAt] = now;
        const versionKey = model.schema.options.versionKey;
        if (versionKey && this[versionKey] === undefined) this[versionKey] = 0;
        const raw = storageOrder(this.toObject());
        await collection.insertOne(raw);
        this.isNew = false;
      } else {
        if (timestampPaths && timestampPaths.updatedAt) this[timestampPaths.updatedAt] = now;
        const before = this[STATE].snapshot ? model.$decode(this[STATE].snapshot) : {};
        const current = this.toObject();
        const $set = {};
        const $unset = {};
        for (const key of Object.keys(current)) {
          if (key === '_id') continue;
          if (serialize({ v: current[key] }) !== serialize({ v: before[key] })) $set[key] = current[key];
        }
        for (const key of Object.keys(before)) if (!(key in current)) $unset[key] = '';
        const update = {};
        if (Object.keys($set).length) update.$set = $set;
        if (Object.keys($unset).length) update.$unset = $unset;
        if (Object.keys(update).length) await collection.updateOne({ _id: this._id }, update);
      }
      this[STATE].snapshot = serialize(plain(this));
      this[STATE].castErrors = [];
      return this;
    })().catch((error) => {
      throw mongoose5Error(error);
    });
    if (callback) return callbackify(promise, callback);
    return promise;
  }

  remove(callback) {
    return this.deleteOne(callback);
  }

  deleteOne(callback) {
    const model = this.constructor;
    const promise = model.$collection('deleteOne').then((collection) => collection.deleteOne({ _id: this._id })).then(() => this);
    if (callback) return callbackify(promise, callback);
    return promise;
  }

  populate() {
    throw notSupported('populate()');
  }

  execPopulate() {
    throw notSupported('populate()');
  }
}

/**
 * Compiles a model class. The data of a document is stored in its own enumerable
 * properties (so JSON.stringify / property access work like with Mongoose documents).
 */
function compileModel(mongoose, name, schema, collectionName) {
  const connection = mongoose.connection;

  class Model extends Document {
    constructor(data = {}, fields, skipInit) {
      super();
      Object.defineProperty(this, STATE, {
        value: { isNew: true, castErrors: [], snapshot: null, errors: undefined }, enumerable: false, writable: true,
      });
      if (skipInit === true) return;
      const { document, castErrors } = buildDocument(schema, data);
      this[STATE].castErrors = castErrors;
      assignData(this, document);
    }

    static get collection() {
      return connection.collection(collectionName);
    }

    static get db() {
      return connection;
    }

    static get base() {
      return mongoose;
    }

    static async $collection(op) {
      await connection.whenReady(collectionName, op);
      return connection.collection(collectionName);
    }

    static $decode(snapshot) {
      const { deserialize } = requireCore('core/Serializer');
      return deserialize(snapshot);
    }

    /** Document from a raw MongoDB document (Mongoose 5 init: default paths first). */
    static hydrate(raw, projection) {
      const doc = new Model(undefined, undefined, true);
      doc.isNew = false;
      const data = {};
      if (!projection || Object.keys(projection).length === 0) {
        for (const [path, schemaType] of schema.paths) {
          if (path === '_id' || !hasDefault(schemaType) || path.includes('.')) continue;
          const value = raw[path] !== undefined ? raw[path] : defaultValue(schemaType, raw);
          if (value !== undefined) data[path] = value;
        }
      }
      for (const key of Object.keys(raw)) if (!(key in data)) data[key] = raw[key];
      assignData(doc, data);
      doc[STATE].snapshot = serialize(plain(doc));
      return doc;
    }

    // ---- reads ----------------------------------------------------------------------

    static find(conditions, projection, options, callback) {
      [conditions, projection, options, callback] = normalizeArgs(conditions, projection, options, callback);
      const query = new Query(Model, 'find', conditions, options);
      if (projection) query.select(projection);
      if (options && options.lean) query.lean(options.lean);
      return callback ? (query.exec(callback), query) : query;
    }

    static findOne(conditions, projection, options, callback) {
      [conditions, projection, options, callback] = normalizeArgs(conditions, projection, options, callback);
      const query = new Query(Model, 'findOne', conditions, options);
      if (projection) query.select(projection);
      if (options && options.lean) query.lean(options.lean);
      return callback ? (query.exec(callback), query) : query;
    }

    static findById(id, projection, options, callback) {
      if (typeof projection === 'function') return Model.findOne({ _id: id }, projection);
      return Model.findOne(id === undefined ? { _id: null } : { _id: id }, projection, options, callback);
    }

    static countDocuments(conditions, callback) {
      if (typeof conditions === 'function') [callback, conditions] = [conditions, {}];
      const query = new Query(Model, 'countDocuments', conditions);
      return callback ? (query.exec(callback), query) : query;
    }

    static count(conditions, callback) {
      return Model.countDocuments(conditions, callback);
    }

    static estimatedDocumentCount(options, callback) {
      if (typeof options === 'function') callback = options;
      const query = new Query(Model, 'estimatedDocumentCount', {});
      return callback ? (query.exec(callback), query) : query;
    }

    static distinct(field, conditions, callback) {
      if (typeof conditions === 'function') [callback, conditions] = [conditions, {}];
      const query = new Query(Model, 'distinct', conditions);
      query._distinct = field;
      return callback ? (query.exec(callback), query) : query;
    }

    static exists(conditions, callback) {
      const query = new Query(Model, 'exists', conditions);
      return callback ? (query.exec(callback), undefined) : query.exec();
    }

    static where(path, value) {
      return new Query(Model, 'find', {}).where(path, value);
    }

    // ---- writes ---------------------------------------------------------------------

    static create(...args) {
      const callback = lastCallback(args);
      let docs = args;
      let single = false;
      if (args.length === 1 && Array.isArray(args[0])) docs = args[0];
      else if (args.length === 1) single = true;
      if (args.length === 2 && isPlainObject(args[1]) && !Array.isArray(args[0]) && args[1] && (args[1].session || args[1].validateBeforeSave !== undefined)) {
        docs = [args[0]];
        single = true;
      }
      const promise = Promise.all(docs.map((doc) => (doc instanceof Model ? doc : new Model(doc)).save()))
        .then((saved) => (single ? saved[0] : saved));
      if (callback) return callbackify(promise, callback);
      return promise;
    }

    static insertMany(docs, options, callback) {
      if (typeof options === 'function') [callback, options] = [options, {}];
      options = options || {};
      const promise = (async () => {
        const list = Array.isArray(docs) ? docs : [docs];
        const ordered = options.ordered !== false;
        const built = list.map((doc) => (doc instanceof Model ? doc : new Model(doc)));
        const outcomes = await Promise.all(built.map((doc) => doc.validate().then(() => null, (error) => error)));
        const firstError = outcomes.find(Boolean);
        if (firstError && ordered) throw firstError;
        const valid = built.filter((_, index) => !outcomes[index]);
        if (valid.length === 0) return [];
        const { timestampPaths } = schema;
        const now = new Date();
        const versionKey = schema.options.versionKey;
        for (const doc of valid) {
          if (timestampPaths && timestampPaths.createdAt && doc[timestampPaths.createdAt] === undefined) doc[timestampPaths.createdAt] = now;
          if (timestampPaths && timestampPaths.updatedAt && doc[timestampPaths.updatedAt] === undefined) doc[timestampPaths.updatedAt] = now;
          if (versionKey && doc[versionKey] === undefined) doc[versionKey] = 0;
        }
        const collection = await Model.$collection('insertMany');
        const rawDocs = valid.map((doc) => storageOrder(doc.toObject()));
        const result = await collection.insertMany(rawDocs, { ordered });
        valid.forEach((doc) => {
          doc.isNew = false;
          doc[STATE].snapshot = serialize(plain(doc));
        });
        if (options.rawResult) return { ...result, mongoose: { validationErrors: outcomes.filter(Boolean) } };
        if (options.lean) return rawDocs;
        return valid;
      })().catch((error) => {
        throw mongoose5Error(error);
      });
      if (callback) return callbackify(promise, callback);
      return promise;
    }

    static updateOne(conditions, update, options, callback) {
      return Model.$write('updateOne', conditions, update, options, callback);
    }

    static updateMany(conditions, update, options, callback) {
      return Model.$write('updateMany', conditions, update, options, callback);
    }

    static update(conditions, update, options, callback) {
      if (typeof options === 'function') [callback, options] = [options, {}];
      return Model.$write(options && options.multi ? 'updateMany' : 'updateOne', conditions, update, options, callback);
    }

    static replaceOne(conditions, replacement, options, callback) {
      return Model.$write('replaceOne', conditions, replacement, options, callback);
    }

    static findOneAndUpdate(conditions, update, options, callback) {
      return Model.$write('findOneAndUpdate', conditions, update, options, callback);
    }

    static findByIdAndUpdate(id, update, options, callback) {
      return Model.$write('findOneAndUpdate', { _id: id }, update, options, callback);
    }

    static findOneAndReplace(conditions, replacement, options, callback) {
      return Model.$write('findOneAndReplace', conditions, replacement, options, callback);
    }

    static $write(op, conditions, update, options, callback) {
      if (typeof options === 'function') [callback, options] = [options, {}];
      if (typeof update === 'function') [callback, update] = [update, {}];
      const query = new Query(Model, op, conditions || {}, options || {});
      query._update = update;
      if (options && (options.select || options.fields || options.projection)) {
        query.select(parseSpec(options.select || options.fields || options.projection, { negativeValue: 0 }));
      }
      if (options && options.lean) query.lean(options.lean);
      if (options && options.sort) query.sort(options.sort);
      return callback ? (query.exec(callback), query) : query;
    }

    static deleteOne(conditions, callback) {
      if (typeof conditions === 'function') [callback, conditions] = [conditions, {}];
      const query = new Query(Model, 'deleteOne', conditions);
      return callback ? (query.exec(callback), query) : query;
    }

    static deleteMany(conditions, callback) {
      if (typeof conditions === 'function') [callback, conditions] = [conditions, {}];
      const query = new Query(Model, 'deleteMany', conditions);
      return callback ? (query.exec(callback), query) : query;
    }

    static remove(conditions, callback) {
      return Model.deleteMany(conditions, callback);
    }

    static findOneAndDelete(conditions, options, callback) {
      if (typeof options === 'function') [callback, options] = [options, {}];
      const query = new Query(Model, 'findOneAndDelete', conditions, options || {});
      if (options && (options.select || options.projection)) query.select(options.select || options.projection);
      return callback ? (query.exec(callback), query) : query;
    }

    static findOneAndRemove(conditions, options, callback) {
      return Model.findOneAndDelete(conditions, options, callback);
    }

    static findByIdAndDelete(id, options, callback) {
      return Model.findOneAndDelete({ _id: id }, options, callback);
    }

    static findByIdAndRemove(id, options, callback) {
      return Model.findOneAndDelete({ _id: id }, options, callback);
    }

    static aggregate(pipeline, callback) {
      const run = async () => {
        const collection = await Model.$collection('aggregate');
        return collection.aggregate(pipeline || []).toArray();
      };
      if (typeof callback === 'function') return callbackify(run().catch((error) => { throw mongoose5Error(error); }), callback);
      return {
        exec: (cb) => {
          const promise = run().catch((error) => { throw mongoose5Error(error); });
          if (cb) return callbackify(promise, cb);
          return promise;
        },
        then: (resolve, reject) => run().catch((error) => { throw mongoose5Error(error); }).then(resolve, reject),
        catch: (reject) => run().catch((error) => { throw mongoose5Error(error); }).catch(reject),
        allowDiskUse() { return this; },
        option() { return this; },
      };
    }

    static bulkWrite() {
      throw notSupported('Model.bulkWrite()');
    }

    static populate() {
      throw notSupported('Model.populate()');
    }

    static watch() {
      throw notSupported('Model.watch()');
    }

    static discriminator() {
      throw notSupported('discriminators');
    }

    // ---- indexes --------------------------------------------------------------------

    static async ensureIndexes() {
      const collection = await Model.$collection('createIndex');
      for (const [fields, indexOptions] of schema.indexes()) {
        // eslint-disable-next-line no-await-in-loop
        await collection.createIndex(fields, indexOptions);
      }
    }

    static createIndexes(callback) {
      const promise = Model.ensureIndexes();
      if (callback) return callbackify(promise, callback);
      return promise;
    }

    static init(callback) {
      if (!Model.$init) {
        Model.$init = connection.whenOpen().then(() => {
          if (schema.options.autoIndex === false || mongoose.get('autoIndex') === false || schema.indexes().length === 0) return undefined;
          return Model.ensureIndexes().then(
            () => Model.emit('index'),
            (error) => {
              // Mongoose reports index errors on the "index" event; never silently.
              console.warn(`[db-adapter-mongoose] index build failed for ${collectionName}: ${error.message}`);
              Model.emit('index', error);
            },
          );
        });
        Model.$init.catch(() => {});
      }
      if (callback) return callbackify(Model.$init, callback);
      return Model.$init;
    }
  }

  const emitter = new EventEmitter();
  for (const method of ['on', 'once', 'emit', 'removeListener', 'off', 'listeners']) Model[method] = emitter[method].bind(emitter);
  Object.defineProperty(Model, 'name', { value: 'model' });
  Model.modelName = name;
  Model.schema = schema;
  Model.collectionName = collectionName;
  Object.assign(Model, schema.statics);
  Object.assign(Model.prototype, schema.methods);
  return Model;
}

function normalizeArgs(conditions, projection, options, callback) {
  if (typeof conditions === 'function') return [{}, undefined, undefined, conditions];
  if (typeof projection === 'function') return [conditions, undefined, undefined, projection];
  if (typeof options === 'function') return [conditions, projection, undefined, options];
  return [conditions, projection, options, callback];
}

module.exports = { compileModel, Document, STATE };
