'use strict';

const { requireCore } = require('./core');
const { castFilter, castUpdate, buildDocument, getIn, defaultValue, hasDefault } = require('./cast');
const { notSupported } = require('./errors');

const { isPlainObject } = requireCore('core/types');
const { splitPath } = requireCore('core/paths');

function parseSpec(spec, { negativeValue }) {
  if (spec === undefined || spec === null) return undefined;
  if (typeof spec === 'string') {
    const result = {};
    for (const token of spec.split(/\s+/).filter(Boolean)) {
      if (token.startsWith('+')) throw notSupported(`select("+${token.slice(1)}") (select: false paths)`);
      if (token.startsWith('-')) result[token.slice(1)] = negativeValue;
      else result[token] = 1;
    }
    return result;
  }
  if (Array.isArray(spec)) return Object.fromEntries(spec.map((item) => (Array.isArray(item) ? item : [item, 1])));
  return spec;
}

/** Converts errors of the MongoDB layer to the names Mongoose 5 (driver 3.6) used. */
function mongoose5Error(error) {
  if (error && error.name === 'MongoServerError') error.name = 'MongoError';
  else if (error && error.name === 'MongoBulkWriteError') error.name = 'BulkWriteError';
  return error;
}

/** Calls a Node-style callback outside the promise chain (an exception thrown by it is not swallowed). */
function callbackify(promise, callback) {
  promise.then(
    (result) => process.nextTick(() => callback(null, result)),
    (error) => process.nextTick(() => callback(error)),
  );
}

/**
 * Mongoose 5 Query subset: thenable, exec(callback), sort / skip / limit / select / lean.
 */
class Query {
  constructor(model, op, conditions = {}, options = {}) {
    this.model = model;
    this.op = op;
    this._conditions = conditions || {};
    this._fields = undefined;
    this._update = undefined;
    this.options = { ...options };
    this._mongooseOptions = {};
  }

  // ---- building -----------------------------------------------------------------------

  where(path, value) {
    if (isPlainObject(path)) Object.assign(this._conditions, path);
    else if (value !== undefined) this._conditions[path] = value;
    return this;
  }

  find(conditions, callback) {
    this.op = 'find';
    if (typeof conditions === 'function') return this.exec(conditions);
    if (conditions) Object.assign(this._conditions, conditions);
    return callback ? this.exec(callback) : this;
  }

  findOne(conditions, callback) {
    this.op = 'findOne';
    if (typeof conditions === 'function') return this.exec(conditions);
    if (conditions) Object.assign(this._conditions, conditions);
    return callback ? this.exec(callback) : this;
  }

  sort(spec) {
    this.options.sort = parseSpec(spec, { negativeValue: -1 });
    return this;
  }

  skip(value) {
    this.options.skip = value;
    return this;
  }

  limit(value) {
    this.options.limit = value;
    return this;
  }

  select(spec) {
    this._fields = { ...(this._fields || {}), ...parseSpec(spec, { negativeValue: 0 }) };
    return this;
  }

  projection(spec) {
    if (arguments.length === 0) return this._fields;
    this._fields = parseSpec(spec, { negativeValue: 0 });
    return this;
  }

  lean(value = true) {
    this._mongooseOptions.lean = Boolean(value);
    return this;
  }

  setOptions(options) {
    for (const key of Object.keys(options || {})) {
      if (key === 'lean') this.lean(options.lean);
      else if (key === 'populate') throw notSupported('populate');
      else this.options[key] = options[key];
    }
    return this;
  }

  maxTimeMS(value) {
    this.options.maxTimeMS = value;
    return this;
  }

  batchSize(value) {
    this.options.batchSize = value;
    return this;
  }

  hint() {
    return this;
  }

  comment() {
    return this;
  }

  read() {
    return this;
  }

  session(session) {
    if (session) throw notSupported('sessions / transactions');
    return this;
  }

  populate() {
    throw notSupported('populate()');
  }

  cursor() {
    throw notSupported('Query.cursor()');
  }

  countDocuments(conditions, callback) {
    this.op = 'countDocuments';
    if (typeof conditions === 'function') return this.exec(conditions);
    if (conditions) Object.assign(this._conditions, conditions);
    return callback ? this.exec(callback) : this;
  }

  count(conditions, callback) {
    return this.countDocuments(conditions, callback);
  }

  distinct(field, conditions, callback) {
    this.op = 'distinct';
    this._distinct = field;
    if (typeof conditions === 'function') return this.exec(conditions);
    if (conditions) Object.assign(this._conditions, conditions);
    return callback ? this.exec(callback) : this;
  }

  getFilter() {
    return this._conditions;
  }

  getQuery() {
    return this._conditions;
  }

  getUpdate() {
    return this._update;
  }

  getOptions() {
    return this.options;
  }

  // ---- execution ----------------------------------------------------------------------

  exec(op, callback) {
    if (typeof op === 'function') {
      callback = op;
      op = undefined;
    }
    if (typeof op === 'string') this.op = op;
    const promise = this.run().catch((error) => {
      throw mongoose5Error(error);
    });
    if (callback) {
      callbackify(promise, callback);
      return undefined;
    }
    return promise;
  }

  then(resolve, reject) {
    return this.exec().then(resolve, reject);
  }

  catch(reject) {
    return this.exec().catch(reject);
  }

  finally(handler) {
    return this.exec().finally(handler);
  }

  findOptions() {
    const options = {};
    if (this._fields && Object.keys(this._fields).length) options.projection = this._fields;
    for (const key of ['sort', 'skip', 'limit', 'maxTimeMS', 'batchSize']) {
      if (this.options[key] !== undefined) options[key] = this.options[key];
    }
    return options;
  }

  async run() {
    const model = this.model;
    const collection = await model.$collection(this.op);
    const filter = castFilter(model.schema, this._conditions, model.modelName);
    const lean = this._mongooseOptions.lean || this.options.lean;
    const shape = (raw) => (raw === null || raw === undefined ? null : lean ? raw : model.hydrate(raw, this._fields));
    switch (this.op) {
      case 'find': {
        const documents = await collection.find(filter, this.findOptions()).toArray();
        return documents.map(shape);
      }
      case 'findOne':
        return shape(await collection.findOne(filter, this.findOptions()));
      case 'countDocuments':
        return collection.countDocuments(filter, { skip: this.options.skip, limit: this.options.limit });
      case 'estimatedDocumentCount':
        return collection.estimatedDocumentCount();
      case 'distinct':
        return collection.distinct(this._distinct, filter);
      case 'exists':
        return Boolean(await collection.findOne(filter, { projection: { _id: 1 } }));
      case 'updateOne':
      case 'updateMany':
      case 'replaceOne': {
        const replace = this.op === 'replaceOne' || this.options.overwrite;
        const update = this.castedUpdate(replace);
        // Mongoose 5: nothing left to update (e.g. every path removed by strict mode).
        if (!replace && Object.keys(update).length === 0) return { ok: 0, n: 0, nModified: 0 };
        const options = { upsert: Boolean(this.options.upsert) };
        let result;
        if (replace) result = await collection.replaceOne(filter, update, options);
        else if (this.op === 'updateMany') result = await collection.updateMany(filter, update, options);
        else result = await collection.updateOne(filter, update, options);
        // Raw server reply of Mongoose 5: { n, upserted?, nModified, ok }.
        const outcome = { n: result.matchedCount + result.upsertedCount };
        if (result.upsertedId !== null && result.upsertedId !== undefined) outcome.upserted = [{ index: 0, _id: result.upsertedId }];
        outcome.nModified = result.modifiedCount;
        outcome.ok = 1;
        return outcome;
      }
      case 'deleteOne':
      case 'deleteMany': {
        const result = this.op === 'deleteOne' ? await collection.deleteOne(filter) : await collection.deleteMany(filter);
        return { n: result.deletedCount, ok: 1, deletedCount: result.deletedCount };
      }
      case 'findOneAndUpdate':
      case 'findOneAndReplace': {
        const replace = this.op === 'findOneAndReplace' || this.options.overwrite;
        let update = this.castedUpdate(replace);
        if (!replace && Object.keys(update).length === 0) {
          // Mongoose 5: an empty update is a findOne, or an upsert of the filter fields.
          if (!this.options.upsert) {
            return shape(await collection.findOne(filter, { projection: this._fields || this.options.fields || this.options.projection, sort: this.options.sort }));
          }
          const { _id, ...fields } = filter;
          update = { $set: fields };
        }
        const returnAfter = this.options.new === true || this.options.returnOriginal === false || this.options.returnDocument === 'after';
        const options = {
          upsert: Boolean(this.options.upsert),
          sort: this.options.sort,
          projection: this._fields || this.options.fields || this.options.projection,
          returnDocument: returnAfter ? 'after' : 'before',
          includeResultMetadata: true,
        };
        const result = replace
          ? await collection.findOneAndReplace(filter, update, options)
          : await collection.findOneAndUpdate(filter, update, options);
        if (this.options.rawResult) return { ...result, value: shape(result.value) };
        return shape(result.value);
      }
      case 'findOneAndDelete':
      case 'findOneAndRemove': {
        const result = await collection.findOneAndDelete(filter, {
          sort: this.options.sort, projection: this._fields || this.options.fields || this.options.projection, includeResultMetadata: true,
        });
        if (this.options.rawResult) return { ...result, value: shape(result.value) };
        return shape(result.value);
      }
      default:
        throw notSupported(`query operation ${this.op}`);
    }
  }

  castedUpdate(replace) {
    const schema = this.model.schema;
    const source = cloneUpdate(this._update || {});
    if (this.options.upsert) decorateWithVersionKey(source, replace, schema.options.versionKey);
    const update = castUpdate(schema, source, this.model.modelName, {
      overwrite: replace,
      timestamps: this.options.timestamps !== false,
      upsert: Boolean(this.options.upsert),
    });
    if (!replace && this.options.upsert && this.options.setDefaultsOnInsert) {
      const touched = new Set(Object.values(update).flatMap((fields) => Object.keys(fields || {})).concat(Object.keys(this._conditions)));
      const defaults = {};
      for (const [path, schemaType] of schema.paths) {
        if (path === '_id' || touched.has(path) || !hasDefault(schemaType)) continue;
        if (getIn(this._conditions, splitPath(path)) !== undefined) continue;
        const value = defaultValue(schemaType, {});
        if (value !== undefined) defaults[path] = value;
      }
      if (Object.keys(defaults).length) update.$setOnInsert = { ...(update.$setOnInsert || {}), ...buildDocument(schema, defaults, { applyDefaults: false }).document };
    }
    return update;
  }
}

function cloneUpdate(update) {
  const copy = {};
  for (const key of Object.keys(update)) {
    const value = update[key];
    copy[key] = key.startsWith('$') && value && typeof value === 'object' && !Array.isArray(value) ? { ...value } : value;
  }
  return copy;
}

/** Mongoose 5 (Model._decorateUpdateWithVersionKey): an upsert creates the document with __v: 0. */
function decorateWithVersionKey(update, overwrite, versionKey) {
  if (!versionKey) return;
  const touched = Object.keys(update).some((key) => (key.startsWith('$')
    ? update[key] && typeof update[key] === 'object' && Object.keys(update[key]).some((path) => path === versionKey || path.startsWith(`${versionKey}.`))
    : key === versionKey || key.startsWith(`${versionKey}.`)));
  if (touched) return;
  if (overwrite) update[versionKey] = 0;
  else update.$setOnInsert = { ...(update.$setOnInsert || {}), [versionKey]: 0 };
}

module.exports = { Query, callbackify, mongoose5Error, parseSpec };
