'use strict';

const { Readable } = require('stream');
const { compileFilter } = require('../core/QueryMatcher');
const { compileProjection } = require('../core/projection');
const { normalizeSort, sortIterable } = require('../core/sort');
const { compilePipeline, runStages } = require('../core/AggregationRunner');
const { paced } = require('../adapters/BaseAdapter');
const { toNumber } = require('../core/types');
const { MongoError, NotSupportedError, MongoInvalidArgumentError } = require('../errors');

class MongoCursorInUseError extends MongoError {
  constructor() {
    super('Cursor is already initialized');
    this.name = 'MongoCursorInUseError';
  }
}

/** Common cursor behaviour: next / hasNext / toArray / for await / stream / close. */
class AbstractCursor {
  constructor(collection, options = {}) {
    this.collection = collection;
    this.options = { ...options };
    this.iterator = null;
    this.peeked = undefined;
    this.isClosed = false;
    this.transforms = [];
    if (options.session) throw new NotSupportedError('Sessions are not supported by db-adapter');
    if (options.collation) throw new NotSupportedError('Collation is not supported by db-adapter');
  }

  get closed() {
    return this.isClosed;
  }

  get namespace() {
    return { db: this.collection.dbName, collection: this.collection.collectionName };
  }

  assertNotStarted() {
    if (this.iterator || this.isClosed) throw new MongoCursorInUseError();
  }

  batchSize(value) {
    this.assertNotStarted();
    this.options.batchSize = value;
    return this;
  }

  maxTimeMS(value) {
    this.assertNotStarted();
    if (typeof value !== 'number') throw new MongoInvalidArgumentError('Argument for maxTimeMS must be a number');
    this.options.maxTimeMS = value;
    return this;
  }

  comment(value) {
    this.assertNotStarted();
    this.options.comment = value;
    return this;
  }

  withReadPreference() {
    return this;
  }

  map(transform) {
    this.assertNotStarted();
    this.transforms.push(transform);
    return this;
  }

  deadline() {
    const ms = this.options.maxTimeMS;
    return ms ? Date.now() + ms : null;
  }

  async start() {
    if (!this.iterator) {
      await this.collection.client.ensureConnected();
      this.iterator = this.generate()[Symbol.asyncIterator]();
    }
    return this.iterator;
  }

  async read() {
    if (this.peeked !== undefined) {
      const value = this.peeked;
      this.peeked = undefined;
      return value;
    }
    if (this.isClosed) return null;
    const iterator = await this.start();
    try {
      const { value, done } = await iterator.next();
      if (done) {
        this.isClosed = true;
        return null;
      }
      return value;
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  async next() {
    const value = await this.read();
    if (value === null) return null;
    return this.transforms.reduce((current, transform) => transform(current), value);
  }

  async tryNext() {
    return this.next();
  }

  async hasNext() {
    if (this.peeked !== undefined) return true;
    const value = await this.read();
    if (value === null) return false;
    this.peeked = value;
    return true;
  }

  async toArray() {
    const result = [];
    for (;;) {
      // eslint-disable-next-line no-await-in-loop
      const value = await this.next();
      if (value === null) return result;
      result.push(value);
    }
  }

  async forEach(callback) {
    for (;;) {
      // eslint-disable-next-line no-await-in-loop
      const value = await this.next();
      if (value === null) return;
      if (callback(value) === false) return;
    }
  }

  async *[Symbol.asyncIterator]() {
    try {
      for (;;) {
        const value = await this.next();
        if (value === null) return;
        yield value;
      }
    } finally {
      await this.close();
    }
  }

  stream() {
    return Readable.from(this[Symbol.asyncIterator]());
  }

  async close() {
    this.isClosed = true;
    this.peeked = undefined;
    if (this.iterator && typeof this.iterator.return === 'function') {
      const iterator = this.iterator;
      this.iterator = null;
      await iterator.return();
    }
  }

  rewind() {
    this.iterator = null;
    this.peeked = undefined;
    this.isClosed = false;
  }
}

/** find() cursor. */
class FindCursor extends AbstractCursor {
  constructor(collection, filter = {}, options = {}) {
    super(collection, options);
    this.query = filter === undefined || filter === null ? {} : filter;
    if (options.sort !== undefined) this.options.sort = options.sort;
    if (options.projection !== undefined) this.options.projection = options.projection;
    if (options.limit !== undefined) this.options.limit = options.limit;
    if (options.skip !== undefined) this.options.skip = options.skip;
    for (const unsupported of ['min', 'max', 'returnKey', 'showRecordId', 'tailable', 'awaitData']) {
      if (options[unsupported]) throw new NotSupportedError(`find() option ${unsupported} is not supported by db-adapter`);
    }
  }

  filter(value) {
    this.assertNotStarted();
    this.query = value;
    return this;
  }

  sort(spec, direction) {
    this.assertNotStarted();
    this.options.sort = typeof spec === 'string' && direction !== undefined ? { [spec]: direction } : spec;
    return this;
  }

  skip(value) {
    this.assertNotStarted();
    this.options.skip = value;
    return this;
  }

  limit(value) {
    this.assertNotStarted();
    this.options.limit = value;
    return this;
  }

  project(spec) {
    this.assertNotStarted();
    this.options.projection = spec;
    return this;
  }

  hint() {
    // Index hint: only a performance hint, the result is the same.
    this.assertNotStarted();
    return this;
  }

  allowDiskUse() {
    this.assertNotStarted();
    return this;
  }

  collation() {
    throw new NotSupportedError('Collation is not supported by db-adapter');
  }

  min() {
    throw new NotSupportedError('cursor.min() is not supported by db-adapter');
  }

  max() {
    throw new NotSupportedError('cursor.max() is not supported by db-adapter');
  }

  clone() {
    const copy = new FindCursor(this.collection, this.query, this.options);
    copy.transforms = this.transforms.slice();
    return copy;
  }

  /** Deprecated cursor.count(): number of matching documents (skip / limit applied). */
  async count() {
    return this.collection.countDocuments(this.query, { skip: this.options.skip, limit: this.options.limit });
  }

  async *generate() {
    const { adapter, ns } = await this.collection.storage();
    const config = adapter.config;
    const match = compileFilter(this.query);
    const fields = normalizeSort(this.options.sort);
    const project = compileProjection(this.options.projection);
    const skip = Math.max(0, toNumber(this.options.skip || 0));
    let limit = Math.abs(toNumber(this.options.limit || 0));
    if (!Number.isFinite(limit)) limit = 0;
    const selection = adapter.select(ns, { filter: this.query, match, sortFields: fields.length ? fields : null });
    let documents = paced(mapDocuments(selection.iterable), { deadline: this.deadline(), batchSize: config.batchSize });
    if (fields.length && !selection.sorted) {
      const sorted = await sortIterable(documents, fields, { keep: limit ? skip + limit : Infinity, maxDocs: config.maxSortDocs });
      documents = sorted;
    }
    let index = 0;
    let produced = 0;
    for await (const document of documents) {
      if (index++ < skip) continue;
      yield project ? project(document) : document;
      if (limit && ++produced >= limit) return;
    }
  }
}

async function* mapDocuments(iterable) {
  for await (const entry of iterable) yield entry.document;
}

/** aggregate() cursor. */
class AggregationCursor extends AbstractCursor {
  constructor(collection, pipeline = [], options = {}) {
    super(collection, options);
    this.pipeline = pipeline;
    if (options.let) throw new NotSupportedError('aggregate() option let is not supported by db-adapter');
  }

  clone() {
    return new AggregationCursor(this.collection, this.pipeline, this.options);
  }

  async *generate() {
    const { adapter, ns } = await this.collection.storage();
    const config = adapter.config;
    const stages = compilePipeline(this.pipeline);
    // Leading $match [+ $sort] [+ $skip / $limit] are executed by the storage (SQL for sqlite_json1).
    let position = 0;
    let filter = {};
    let sortSpec;
    let skip = 0;
    let limit = 0;
    if (stages[position] && stages[position].name === '$match') {
      filter = stages[position].spec;
      position++;
    }
    if (stages[position] && stages[position].name === '$sort') {
      sortSpec = stages[position].spec;
      position++;
    }
    while (stages[position] && (stages[position].name === '$skip' || (stages[position].name === '$limit' && !limit))) {
      if (stages[position].name === '$skip') {
        if (limit) break;
        skip += stages[position].value;
      } else limit = stages[position].value;
      position++;
    }
    const cursor = new FindCursor(this.collection, filter, { sort: sortSpec, skip, limit, maxTimeMS: this.options.maxTimeMS });
    const source = cursor.generate();
    const output = runStages(source, stages.slice(position), {
      maxSortDocs: config.maxSortDocs, maxGroups: config.maxGroups, now: new Date(),
    });
    try {
      yield* paced(output, { deadline: this.deadline(), batchSize: config.batchSize });
    } finally {
      if (typeof source.return === 'function') await source.return();
    }
  }
}

module.exports = { AbstractCursor, FindCursor, AggregationCursor, MongoCursorInUseError };
