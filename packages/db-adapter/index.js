'use strict';

/**
 * db-adapter: require('db-adapter') instead of require('mongodb').
 *
 *   DB_DRIVER=mongodb (default)  -> the official MongoDB driver of the application, unchanged
 *   DB_DRIVER=sqlite | sqlite_json1 | lmdb | rocksdb | nedb
 *                                -> MongoDB-compatible facade over the embedded engine (DB_PATH)
 *   DB_DRIVER=unqlite            -> DriverUnavailableError (see DatabaseFactory.js)
 *
 * The driver is chosen when this module is first required.
 */
const { readConfig, DRIVERS } = require('./config');
const errors = require('./errors');

const config = readConfig();

function embeddedExports() {
  const types = require('./core/types');
  const { MongoClient } = require('./facade/MongoClient');
  const { Db } = require('./facade/Db');
  const { Collection } = require('./facade/Collection');
  const { FindCursor, AggregationCursor, MongoCursorInUseError } = require('./facade/Cursor');
  const { UNAVAILABLE } = require('./DatabaseFactory');
  if (UNAVAILABLE[config.driver]) {
    throw new errors.DriverUnavailableError(UNAVAILABLE[config.driver], { driver: config.driver });
  }
  return {
    MongoClient,
    Db,
    Collection,
    FindCursor,
    AggregationCursor,
    ObjectId: types.ObjectId,
    Binary: types.Binary,
    Long: types.Long,
    Decimal128: types.Decimal128,
    Timestamp: types.Timestamp,
    Double: types.Double,
    Int32: types.Int32,
    BSONRegExp: types.BSONRegExp,
    MinKey: types.MinKey,
    MaxKey: types.MaxKey,
    ReturnDocument: Object.freeze({ BEFORE: 'before', AFTER: 'after' }),
    MongoError: errors.MongoError,
    MongoServerError: errors.MongoServerError,
    MongoInvalidArgumentError: errors.MongoInvalidArgumentError,
    MongoNotConnectedError: errors.MongoNotConnectedError,
    MongoBulkWriteError: errors.MongoBulkWriteError,
    MongoCursorInUseError,
  };
}

let api;
if (config.driver === 'mongodb') {
  // Same objects as require('mongodb') (copied references): nothing is wrapped.
  api = { ...require('./adapters/MongoDBAdapter').loadMongoDriver() };
} else {
  api = embeddedExports();
}

module.exports = api;

// db-adapter specific members (do not exist in the mongodb package).
Object.defineProperty(module.exports, 'dbAdapter', {
  enumerable: false,
  value: Object.freeze({
    driver: config.driver,
    config,
    drivers: DRIVERS,
    NotSupportedError: errors.NotSupportedError,
    DriverUnavailableError: errors.DriverUnavailableError,
  }),
});
