'use strict';
const path = require('path');
const fs = require('fs');
const knexLib = require('knex');
const config = require('./config');

function buildKnexConfig(c = config.db) {
  if (c.client === 'mysql') {
    return {
      client: 'mysql2',
      connection: { host: c.host, port: c.port, user: c.user, password: c.password, database: c.database, timezone: 'Z', dateStrings: true },
      pool: { min: 1, max: 10 },
    };
  }
  const file = c.filename === ':memory:' ? ':memory:' : path.resolve(c.filename);
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  return {
    client: 'better-sqlite3',
    connection: { filename: file },
    useNullAsDefault: true,
    pool: file === ':memory:' ? { min: 1, max: 1 } : undefined,
  };
}

function createDb(c) {
  return knexLib(buildKnexConfig(c));
}

module.exports = { createDb, buildKnexConfig };
