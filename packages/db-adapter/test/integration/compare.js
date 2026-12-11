'use strict';

/**
 * End-to-end check with the real application code (npm run test:integration):
 *   mqttClient models (mongoose shim) write, web_manager services / CSV worker read.
 * Runs run.js once on a real MongoDB (mongodb-memory-server, DB_DRIVER=mongodb, the real
 * mongoose 5 and mongodb driver) and once per embedded engine; outputs must be identical.
 */
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { MongoMemoryServer } = require('mongodb-memory-server');

const ENGINES = (process.argv[2] || 'sqlite,sqlite_json1,lmdb,rocksdb,nedb').split(',');

// mqttClient's SensorData model writes to "sensor_datas" (mongoose 5 pluralize); web_manager
// reads MONGODB_DEVICE_COLLECTION (default "sensor_data"), so point it at the real collection.
const COMMON = { MONGODB_DB: 'iot', MONGODB_DEVICE_COLLECTION: 'sensor_datas' };

function run(env) {
  try {
    return execFileSync(process.execPath, ['-r', path.join(__dirname, 'hook.js'), path.join(__dirname, 'run.js')], {
      env: { ...process.env, ...COMMON, ...env }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    return `ERROR ${error.stderr}`;
  }
}

(async () => {
  const server = await MongoMemoryServer.create();
  let expected;
  try {
    expected = run({ DB_DRIVER: 'mongodb', MONGODB_URI: server.getUri(), MQTT_MONGO_URI: `${server.getUri()}iot`, MONGODB_DB: 'iot' });
  } finally {
    await server.stop();
  }
  if (expected.startsWith('ERROR')) {
    console.error('Reference run (DB_DRIVER=mongodb) failed:', expected);
    process.exit(1);
  }
  let failed = 0;
  for (const engine of ENGINES) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `db-adapter-integration-${engine}-`));
    const file = engine.startsWith('sqlite') ? path.join(dir, 'iot.db') : path.join(dir, 'store');
    const actual = run({ DB_DRIVER: engine, DB_PATH: file, MONGODB_URI: '', MQTT_MONGO_URI: 'mongodb://embedded/iot', MONGODB_DB: 'iot' });
    const same = actual === expected;
    if (!same) {
      failed++;
      fs.writeFileSync(path.join(dir, 'expected.json'), expected);
      fs.writeFileSync(path.join(dir, 'actual.json'), actual);
    }
    console.log(`${engine.padEnd(13)} ${same ? 'PASS (identical to MongoDB)' : `FAIL (see ${dir})`}`);
  }
  process.exitCode = failed ? 1 : 0;
})();
