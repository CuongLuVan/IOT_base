'use strict';

const { EventEmitter } = require('events');
const { requireCore } = require('./core');
const { Schema, SchemaTypes } = require('./Schema');
const { compileModel, Document } = require('./Model');
const { pluralize: legacyPluralize } = require('./pluralize');
const errors = require('./errors');
const { callbackify } = require('./Query');

const types = requireCore('core/types');
const { MongoClient } = requireCore('facade/MongoClient');
const { redactUri } = requireCore('config');

const STATES = Object.freeze({
  disconnected: 0, connected: 1, connecting: 2, disconnecting: 3,
  0: 'disconnected', 1: 'connected', 2: 'connecting', 3: 'disconnecting',
});

/** mongoose.connection (Mongoose 5 Connection subset) over a db-adapter MongoClient. */
class Connection extends EventEmitter {
  constructor(base) {
    super();
    this.base = base;
    this.readyState = STATES.disconnected;
    this.states = STATES;
    this.models = base.models;
    this.client = null;
    this.db = null;
    this.name = undefined;
    this.waiters = [];
    this.openPromise = null;
    this.openResolve = null;
    this.collections = {};
  }

  whenOpen() {
    if (this.readyState === STATES.connected) return Promise.resolve();
    if (!this.openPromise) this.openPromise = new Promise((resolve) => { this.openResolve = resolve; });
    return this.openPromise;
  }

  /** Mongoose buffering: wait for the connection (bufferTimeoutMS, default 10 s). */
  whenReady(collectionName, op) {
    if (this.readyState === STATES.connected) return Promise.resolve();
    if (this.base.get('bufferCommands') === false) {
      return Promise.reject(new errors.MongooseError(`Cannot call \`${collectionName}.${op}()\` before initial connection is complete if \`bufferCommands = false\`. Make sure you \`await mongoose.connect()\` if you have \`bufferCommands = false\`.`));
    }
    const timeoutMs = Number(this.base.get('bufferTimeoutMS') || 10000);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((waiter) => waiter.resolve !== resolve);
        reject(new errors.MongooseError(`Operation \`${collectionName}.${op}()\` buffering timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.waiters.push({ resolve, timer });
    });
  }

  async openUri(uri, options = {}) {
    if (this.readyState === STATES.connected) return this;
    this.readyState = STATES.connecting;
    this.emit('connecting');
    try {
      this.client = new MongoClient(uri, { dbName: options.dbName, dbAdapterConfig: this.base.dbAdapterConfig });
      await this.client.connect();
    } catch (error) {
      this.readyState = STATES.disconnected;
      this.client = null;
      if (this.listenerCount('error')) this.emit('error', error);
      throw error;
    }
    this.db = this.client.db();
    this.name = this.db.databaseName;
    this.readyState = STATES.connected;
    if (this.base.get('debug')) console.debug(`[db-adapter-mongoose] connected ${redactUri(uri)} -> ${this.client.config.driver} ${this.client.config.path}`);
    for (const waiter of this.waiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.resolve();
    }
    if (this.openResolve) this.openResolve();
    this.openPromise = Promise.resolve();
    this.emit('connected');
    this.emit('open');
    return this;
  }

  collection(name) {
    if (!this.db) throw new errors.MongooseError(`Connection is not open (collection ${name})`);
    if (!this.collections[name]) this.collections[name] = this.db.collection(name);
    return this.collections[name];
  }

  model(name, schema, collection) {
    return this.base.model(name, schema, collection);
  }

  async close(force, callback) {
    if (typeof force === 'function') callback = force;
    const run = async () => {
      if (!this.client) return;
      this.readyState = STATES.disconnecting;
      this.emit('disconnecting');
      await this.client.close();
      this.client = null;
      this.db = null;
      this.collections = {};
      this.openPromise = null;
      this.readyState = STATES.disconnected;
      this.emit('disconnected');
      this.emit('close');
    };
    if (callback) return callbackify(run(), callback);
    return run();
  }

  startSession() {
    throw errors.notSupported('sessions / transactions');
  }
}

/** Mongoose 5 compatible top-level object (subset used by the applications). */
class Mongoose {
  constructor(config) {
    this.dbAdapterConfig = config;
    this.models = {};
    this.options = { pluralization: true, bufferCommands: true, autoIndex: true };
    this._pluralize = legacyPluralize;
    this.connection = new Connection(this);
    this.connections = [this.connection];
    this.Schema = Schema;
    this.SchemaTypes = SchemaTypes;
    this.Types = {
      ObjectId: types.ObjectId,
      Decimal128: types.Decimal128,
      Buffer,
      Array,
      Mixed: SchemaTypes.Mixed,
      Subdocument: undefined,
      Embedded: undefined,
    };
    this.ObjectId = SchemaTypes.ObjectId;
    this.Decimal128 = SchemaTypes.Decimal128;
    this.Mixed = SchemaTypes.Mixed;
    this.Document = Document;
    this.STATES = STATES;
    this.Promise = Promise;
    this.version = '5.11.8-compat (db-adapter)';
    this.Error = Object.assign(errors.MongooseError, {
      CastError: errors.CastError,
      ValidationError: errors.ValidationError,
      ValidatorError: errors.ValidatorError,
      StrictModeError: errors.StrictModeError,
    });
    this.Mongoose = Mongoose;
    // Methods are bound so destructuring (const { connect } = require('mongoose')) works.
    for (const method of ['connect', 'disconnect', 'model', 'set', 'get', 'now', 'pluralize', 'deleteModel', 'modelNames', 'isValidObjectId', 'createConnection', 'startSession']) {
      this[method] = this[method].bind(this);
    }
  }

  set(key, value) {
    this.options[key] = value;
    return this;
  }

  get(key) {
    return this.options[key];
  }

  now() {
    return new Date();
  }

  pluralize(fn) {
    if (arguments.length > 0) this._pluralize = fn;
    return this._pluralize;
  }

  connect(uri, options, callback) {
    if (typeof options === 'function') [callback, options] = [options, {}];
    const promise = this.connection.openUri(uri, options || {}).then(() => {
      Object.values(this.models).forEach((model) => model.init());
      return this;
    });
    if (callback) {
      callbackify(promise, callback);
      return promise.catch(() => {});
    }
    return promise;
  }

  disconnect(callback) {
    const promise = this.connection.close();
    if (callback) return callbackify(promise, callback);
    return promise;
  }

  model(name, schema, collection) {
    if (schema === undefined || typeof schema === 'string') {
      if (this.models[name]) return this.models[name];
      const error = new errors.MongooseError(`Schema hasn't been registered for model "${name}".\nUse mongoose.model(name, schema)`);
      error.name = 'MissingSchemaError';
      throw error;
    }
    if (this.models[name]) {
      const error = new errors.MongooseError(`Cannot overwrite \`${name}\` model once compiled.`);
      error.name = 'OverwriteModelError';
      throw error;
    }
    if (!(schema instanceof Schema)) {
      if (schema && schema.constructor && schema.constructor.name === 'Schema') throw errors.notSupported('schemas created by another mongoose instance');
      schema = new Schema(schema);
    }
    const collectionName = collection || schema.options.collection
      || (this.options.pluralization !== false && this._pluralize ? this._pluralize(name) : name);
    const Model = compileModel(this, name, schema, collectionName);
    this.models[name] = Model;
    if (this.connection.readyState === STATES.connected) Model.init();
    return Model;
  }

  deleteModel(name) {
    const names = name instanceof RegExp ? Object.keys(this.models).filter((item) => name.test(item)) : [name];
    names.forEach((item) => delete this.models[item]);
    return this;
  }

  modelNames() {
    return Object.keys(this.models);
  }

  isValidObjectId(value) {
    if (value === null || value === undefined) return false;
    return types.ObjectId.isValid(value);
  }

  createConnection() {
    throw errors.notSupported('createConnection() (use mongoose.connect())');
  }

  startSession() {
    throw errors.notSupported('sessions / transactions');
  }
}

module.exports = { Mongoose, Connection, STATES };
