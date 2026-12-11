'use strict';

const { Collection } = require('./Collection');
const { MongoInvalidArgumentError, MongoServerError, NotSupportedError } = require('../errors');

/** MongoDB Native Driver compatible Db. */
class Db {
  constructor(client, name) {
    if (typeof name !== 'string' || !name || /[/\\. "$\u0000]/.test(name)) {
      throw new MongoInvalidArgumentError(`Invalid database name "${name}"`);
    }
    this.client = client;
    this.databaseName = name;
    this.collections = new Map();
  }

  collection(name) {
    let collection = this.collections.get(name);
    if (!collection) {
      collection = new Collection(this, name);
      this.collections.set(name, collection);
    }
    return collection;
  }

  listCollections(filter = {}, options = {}) {
    const db = this;
    const load = async () => {
      const adapter = await db.client.ensureConnected();
      const names = await adapter.listCollections(db.databaseName);
      return names
        .filter((name) => filter.name === undefined || filter.name === name)
        .map((name) => (options.nameOnly ? { name, type: 'collection' } : { name, type: 'collection', options: {}, info: { readOnly: false } }));
    };
    return {
      toArray: load,
      async *[Symbol.asyncIterator]() {
        yield* await load();
      },
    };
  }

  async createCollection(name) {
    const adapter = await this.client.ensureConnected();
    const existing = await adapter.listCollections(this.databaseName);
    if (existing.includes(name)) throw new MongoServerError(`Collection ${this.databaseName}.${name} already exists.`, 48, 'NamespaceExists');
    const collection = this.collection(name);
    await adapter.runWrite(() => adapter.register({ db: this.databaseName, collection: name, name: `${this.databaseName}.${name}` }));
    return collection;
  }

  async dropCollection(name) {
    return this.collection(name).drop();
  }

  async dropDatabase() {
    const adapter = await this.client.ensureConnected();
    await adapter.runWrite(() => adapter.dropDatabase(this.databaseName));
    return true;
  }

  async command(command) {
    const adapter = await this.client.ensureConnected();
    const name = Object.keys(command || {})[0];
    if (name === 'ping') return adapter.ping();
    if (name === 'buildInfo' || name === 'buildinfo') return { ok: 1, version: '0.0.0-db-adapter', engine: adapter.name };
    throw new NotSupportedError(`Database command "${name}" is not supported by db-adapter`);
  }

  admin() {
    const db = this;
    return {
      ping: () => db.command({ ping: 1 }),
      command: (command) => db.command(command),
      listDatabases: () => {
        throw new NotSupportedError('listDatabases is not supported by db-adapter');
      },
    };
  }

  stats() {
    throw new NotSupportedError('Db.stats() is not supported by db-adapter');
  }
}

module.exports = { Db };
