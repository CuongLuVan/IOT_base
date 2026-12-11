'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { EJSON } = require('bson');

const ENGINES = ['sqlite', 'sqlite_json1', 'lmdb', 'rocksdb', 'nedb'];

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `db-adapter-${prefix}-`));
}

function engineConfig(driver, dir, extra = {}) {
  const { readConfig } = require('../config');
  const file = driver.startsWith('sqlite') ? path.join(dir, 'data.db') : path.join(dir, 'store');
  return readConfig({ DB_DRIVER: driver, DB_PATH: file, ...extra });
}

/** Comparable form of a scenario outcome (values with key order, or error name + code). */
async function outcome(run) {
  try {
    const value = await run();
    return EJSON.stringify({ value: value === undefined ? null : value }, { relaxed: false });
  } catch (error) {
    return EJSON.stringify({ error: { name: error.name, code: error.code === undefined ? null : error.code } });
  }
}

let reference;

/** Real MongoDB (mongodb-memory-server) shared by the test files of one process. */
async function startReference() {
  if (!reference) {
    const { MongoMemoryServer } = require('mongodb-memory-server');
    const { MongoClient } = require('mongodb');
    reference = (async () => {
      const server = await MongoMemoryServer.create();
      const client = await new MongoClient(server.getUri()).connect();
      return { server, client };
    })();
  }
  return reference;
}

async function stopReference() {
  if (!reference) return;
  const { server, client } = await reference;
  await client.close();
  await server.stop();
  reference = null;
}

module.exports = { ENGINES, tempDir, engineConfig, outcome, startReference, stopReference };
