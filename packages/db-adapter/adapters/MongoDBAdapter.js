'use strict';

const { loadOptional } = require('../core/load');
const { DriverUnavailableError } = require('../errors');

/**
 * DB_DRIVER=mongodb: no translation at all. db-adapter exports the official MongoDB
 * Node.js driver of the application (MongoClient, ObjectId, errors...), so behaviour and
 * results are exactly those of the driver.
 */
function loadMongoDriver() {
  try {
    return loadOptional('mongodb', 'DB_DRIVER=mongodb');
  } catch (error) {
    throw new DriverUnavailableError(`${error.message}`, { cause: error, driver: 'mongodb' });
  }
}

module.exports = { loadMongoDriver };
