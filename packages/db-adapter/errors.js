'use strict';

/**
 * Errors shaped like the MongoDB Node.js driver ones (name, code, codeName), so code that
 * checks `err.code === 11000` or `err.codeName === 'MaxTimeMSExpired'` keeps working.
 */
class MongoError extends Error {
  constructor(message, options = {}) {
    super(message);
    this.name = 'MongoError';
    if (options.cause) this.cause = options.cause;
    if (options.driver) this.driver = options.driver;
    if (options.operation) this.operation = options.operation;
    if (options.collection) this.collection = options.collection;
  }
}

class MongoServerError extends MongoError {
  constructor(message, code, codeName, options = {}) {
    super(message, options);
    this.name = 'MongoServerError';
    this.code = code;
    this.codeName = codeName;
    this.errorResponse = { ok: 0, errmsg: message, code, codeName };
  }
}

class MongoInvalidArgumentError extends MongoError {
  constructor(message, options) {
    super(message, options);
    this.name = 'MongoInvalidArgumentError';
  }
}

class MongoNotConnectedError extends MongoError {
  constructor(message = 'Client must be connected before running operations', options) {
    super(message, options);
    this.name = 'MongoNotConnectedError';
  }
}

class MongoBulkWriteError extends MongoServerError {
  constructor(writeErrors, result, options = {}) {
    const first = writeErrors[0];
    super(first ? first.errmsg : 'Bulk write failed', first ? first.code : 65, first ? first.codeName : 'MultipleErrorsOccurred', options);
    this.name = 'MongoBulkWriteError';
    this.writeErrors = writeErrors.length === 1 ? writeErrors[0] : writeErrors;
    this.result = result;
    this.insertedCount = result.insertedCount;
    this.insertedIds = result.insertedIds;
    if (first && first.keyValue) {
      this.keyPattern = first.keyPattern;
      this.keyValue = first.keyValue;
    }
  }
}

/** The selected engine cannot execute this operator / stage / option exactly. */
class NotSupportedError extends MongoError {
  constructor(message, options) {
    super(message, options);
    this.name = 'NotSupportedError';
    this.code = 'DB_ADAPTER_NOT_SUPPORTED';
  }
}

/** The selected engine cannot be used (library missing, not maintained, wrong platform). */
class DriverUnavailableError extends MongoError {
  constructor(message, options) {
    super(message, options);
    this.name = 'DriverUnavailableError';
    this.code = 'DB_ADAPTER_UNAVAILABLE';
  }
}

function badValue(message, options) {
  return new MongoServerError(message, 2, 'BadValue', options);
}

function duplicateKey(namespace, indexName, keyValue, options) {
  const shown = Object.entries(keyValue)
    .map(([key, value]) => `${key}: ${JSON.stringify(value)}`)
    .join(', ');
  const error = new MongoServerError(
    `E11000 duplicate key error collection: ${namespace} index: ${indexName} dup key: { ${shown} }`,
    11000,
    undefined,
    options,
  );
  error.keyPattern = Object.fromEntries(Object.keys(keyValue).map((key) => [key, 1]));
  error.keyValue = keyValue;
  return error;
}

function maxTimeExpired(options) {
  return new MongoServerError('operation exceeded time limit', 50, 'MaxTimeMSExpired', options);
}

module.exports = {
  MongoError,
  MongoServerError,
  MongoInvalidArgumentError,
  MongoNotConnectedError,
  MongoBulkWriteError,
  NotSupportedError,
  DriverUnavailableError,
  badValue,
  duplicateKey,
  maxTimeExpired,
};
