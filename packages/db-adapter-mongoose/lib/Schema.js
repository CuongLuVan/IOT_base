'use strict';

const { requireCore } = require('./core');
const { notSupported } = require('./errors');

const types = requireCore('core/types');

const { ObjectId, Decimal128, isPlainObject } = types;

/** Schema type markers (Schema.Types.*). */
function Mixed() {}
function ObjectIdType() {}
Object.defineProperty(ObjectIdType, 'name', { value: 'ObjectId' });
function Decimal128Type() {}
Object.defineProperty(Decimal128Type, 'name', { value: 'Decimal128' });

const SchemaTypes = Object.freeze({
  String, Number, Boolean, Date, Buffer, Array, Mixed, ObjectId: ObjectIdType, Decimal128: Decimal128Type,
  Map: function MapType() {},
});

const UNSUPPORTED_OPTIONS = new Set(['get', 'set', 'alias', 'immutable', 'select', 'transform', 'of', 'expires', 'text', 'populate', 'discriminators']);

function resolveType(type, path) {
  if (type === undefined || type === null) return 'Mixed';
  if (type === String || type === 'String' || type === 'string') return 'String';
  if (type === Number || type === 'Number' || type === 'number') return 'Number';
  if (type === Boolean || type === 'Boolean' || type === 'boolean' || type === 'Bool') return 'Boolean';
  if (type === Date || type === 'Date' || type === 'date') return 'Date';
  if (type === Buffer || type === 'Buffer' || type === 'buffer') return 'Buffer';
  if (type === Object || type === Mixed || type === 'Mixed' || type === 'mixed' || type === 'Object') return 'Mixed';
  if (isPlainObject(type) && Object.keys(type).length === 0) return 'Mixed';
  if (type === ObjectIdType || type === ObjectId || type === 'ObjectId' || type === 'ObjectID' || type === 'objectid') return 'ObjectID';
  if (type === Decimal128Type || type === Decimal128 || type === 'Decimal128' || type === 'decimal128') return 'Decimal128';
  if (type === Array || type === 'Array' || type === 'array') return 'Array';
  if (type && type.constructor && type.constructor.name === 'Schema') throw notSupported(`sub-document schema at "${path}"`);
  if (type === SchemaTypes.Map || type === Map) throw notSupported(`Map type at "${path}"`);
  throw notSupported(`schema type ${type && type.name ? type.name : String(type)} at "${path}"`);
}

class Schema {
  constructor(definition = {}, options = {}) {
    this.paths = new Map(); // path -> { path, instance, caster, options }
    this.nested = new Set();
    this.methods = {};
    this.statics = {};
    this._indexes = [];
    this.options = {
      strict: true, versionKey: '__v', _id: true, timestamps: false, minimize: true, autoIndex: null, ...options,
    };
    for (const option of ['toJSON', 'toObject']) {
      if (options[option] && (options[option].transform || options[option].virtuals || options[option].getters)) {
        throw notSupported(`schema option ${option} (transform / virtuals / getters)`);
      }
    }
    if (options.discriminatorKey || options.shardKey || options.capped) throw notSupported('schema options discriminatorKey / shardKey / capped');
    if (definition) this.add(definition);
    if (this.options._id !== false && !this.paths.has('_id')) {
      this.paths.set('_id', { path: '_id', instance: 'ObjectID', options: { auto: true } });
    }
    const timestamps = this.options.timestamps;
    if (timestamps) {
      const createdAt = timestamps === true || timestamps.createdAt === undefined || timestamps.createdAt === true ? 'createdAt' : timestamps.createdAt;
      const updatedAt = timestamps === true || timestamps.updatedAt === undefined || timestamps.updatedAt === true ? 'updatedAt' : timestamps.updatedAt;
      this.timestampPaths = { createdAt: createdAt || null, updatedAt: updatedAt || null };
      for (const path of [createdAt, updatedAt]) {
        if (path && !this.paths.has(path)) this.paths.set(path, { path, instance: 'Date', options: {} });
      }
    }
  }

  add(definition, prefix = '') {
    if (definition instanceof Schema) throw notSupported('Schema.add(Schema)');
    for (const key of Object.keys(definition)) {
      const value = definition[key];
      const path = prefix + key;
      if (key.startsWith('$')) throw new TypeError(`Schema path names cannot start with "$": ${path}`);
      if (isPlainObject(value) && !('type' in value) && Object.keys(value).length > 0 && !(value instanceof Schema)) {
        this.nested.add(path);
        this.add(value, `${path}.`);
        continue;
      }
      this.paths.set(path, this.compilePath(path, value));
    }
    return this;
  }

  compilePath(path, value) {
    let options = {};
    let type = value;
    if (isPlainObject(value) && 'type' in value) {
      options = { ...value };
      type = value.type;
      // Unknown options are ignored like Mongoose does; options that change behaviour and
      // are not implemented fail loudly.
      for (const option of Object.keys(options)) {
        if (UNSUPPORTED_OPTIONS.has(option)) throw notSupported(`schema option "${option}" at "${path}"`);
      }
      if (isPlainObject(type) && Object.keys(type).length > 0 && !('type' in type)) throw notSupported(`nested "type" object at "${path}"`);
    }
    if (value instanceof Schema) throw notSupported(`sub-document schema at "${path}"`);
    if (Array.isArray(type)) {
      const element = type[0];
      if (element instanceof Schema || (isPlainObject(element) && !('type' in element) && Object.keys(element).length > 0)) {
        throw notSupported(`array of sub-documents at "${path}"`);
      }
      const elementOptions = isPlainObject(element) && 'type' in element ? element : {};
      const caster = resolveType(isPlainObject(element) && 'type' in element ? element.type : element, path);
      if (caster === 'Array') throw notSupported(`nested arrays at "${path}"`);
      return { path, instance: 'Array', caster, casterOptions: elementOptions, options };
    }
    const instance = resolveType(type, path);
    return instance === 'Array' ? { path, instance, caster: 'Mixed', casterOptions: {}, options } : { path, instance, options };
  }

  path(name, definition) {
    if (definition === undefined) return this.paths.get(name);
    this.add({ [name]: definition });
    return this;
  }

  pathType(name) {
    if (this.paths.has(name)) return 'real';
    if (this.nested.has(name)) return 'nested';
    return 'adhocOrUndefined';
  }

  eachPath(fn) {
    for (const [path, type] of this.paths) fn(path, type);
  }

  index(fields, options = {}) {
    this._indexes.push([fields, options]);
    return this;
  }

  /** Indexes from schema.index() and from path options index / unique. */
  indexes() {
    const list = [];
    for (const [path, type] of this.paths) {
      const options = type.options || {};
      if (path === '_id') continue;
      if (options.unique) list.push([{ [path]: 1 }, { unique: true, ...(options.sparse ? { sparse: true } : {}), background: true }]);
      else if (options.index) list.push([{ [path]: options.index === -1 ? -1 : 1 }, { background: true, ...(options.sparse ? { sparse: true } : {}) }]);
    }
    return list.concat(this._indexes);
  }

  method(name, fn) {
    if (isPlainObject(name)) Object.assign(this.methods, name);
    else this.methods[name] = fn;
    return this;
  }

  static(name, fn) {
    if (isPlainObject(name)) Object.assign(this.statics, name);
    else this.statics[name] = fn;
    return this;
  }

  set(key, value) {
    this.options[key] = value;
    return this;
  }

  get(key) {
    return this.options[key];
  }

  pre() {
    throw notSupported('middleware (schema.pre)');
  }

  post() {
    throw notSupported('middleware (schema.post)');
  }

  virtual() {
    throw notSupported('virtuals');
  }

  plugin() {
    throw notSupported('plugins');
  }

  loadClass() {
    throw notSupported('schema.loadClass');
  }

  queue() {
    throw notSupported('schema.queue');
  }
}

Schema.Types = SchemaTypes;
Schema.ObjectId = ObjectIdType;

module.exports = { Schema, SchemaTypes };
