// Stores every MQTT message from mqttBroker/MqttBroker1885.js in MongoDB.
// The broker requires mutual TLS with an ECDSA P-256 client certificate whose
// fingerprint is registered for MQTT_CLIENT_ID in mqtt_device_certs.json, and
// only allows the topics listed for that clientId in mqtt_acl.json.
//
// Runs as its own process (independent of index.js / server.js). All settings come
// from the .env file of mqttClient (see app/config/loggerConfig.js and .env.sample):
//   DB_DRIVER=mongodb            -> MongoDB server (APP_MONGO, APP_MONGO_PORT, APP_MONGO_TABLE)
//   DB_DRIVER=sqlite_json1 | ... -> embedded database in DB_PATH through db-adapter
// require('mongoose') resolves to packages/db-adapter-mongoose (package.json), which
// picks the real mongoose 5 or the embedded engine from DB_DRIVER.
var fs = require('fs');
var config = require('./app/config/loggerConfig.js'); // loads .env: before require('mongoose')
var mqtt = require('mqtt');
var mongoose = require('mongoose');
var SensorData = require('./app/models/SensorData.model');

var blocks = [
  { status: 'active', memory: [] },
  { status: 'free', memory: [] }
];
var activeBlock = 0;

console.log('Config: ' + (config.envFile || 'no .env file, environment variables only'));
console.log(config.db.driver === 'mongodb'
  ? 'Storage: MongoDB ' + config.redact(config.db.uri)
  : 'Storage: DB_DRIVER=' + config.db.driver + ' DB_PATH=' + config.db.path + ' database=' + config.db.database);

// Errors that retrying cannot fix: wrong configuration, missing engine library,
// database locked by another process (rocksdb / nedb), unavailable engine (unqlite).
var FATAL_DB_ERRORS = ['DriverUnavailableError', 'NotSupportedError'];
var FATAL_DB_CODES = ['DB_ADAPTER_CONFIG', 'DB_ADAPTER_MISSING_DEPENDENCY', 'DB_ADAPTER_UNAVAILABLE'];
function isFatalDbError(err) {
  return Boolean(err) && (FATAL_DB_ERRORS.indexOf(err.name) !== -1 || FATAL_DB_CODES.indexOf(err.code) !== -1);
}

mongoose.set('useCreateIndex', true);
mongoose.connect(config.db.uri, {
  useNewUrlParser: true,
  useUnifiedTopology: true
}).catch(function (err) {
  console.error('Database connection failed:', err);
  if (isFatalDbError(err)) process.exit(1);
});

var mqttHost = config.mqtt.host;
var mqttPort = config.mqtt.port;
var clientId = config.mqtt.clientId;
var subscribeTopics = config.mqtt.topics;

function readCredential(file, envName) {
  if (!fs.existsSync(file)) {
    console.error('MQTT credential not found: ' + file + ' (set ' + envName + ' or MQTT_CREDENTIALS_DIR; enrol with tools/mqtt-enroll.js)');
    process.exit(1);
  }
  return fs.readFileSync(file);
}

var options = {
  clientId: clientId,
  ca: readCredential(config.mqtt.caFile, 'MQTT_TLS_CA'),
  cert: readCredential(config.mqtt.certFile, 'MQTT_TLS_CERT'),
  key: readCredential(config.mqtt.keyFile, 'MQTT_TLS_KEY'),
  rejectUnauthorized: true,
  // Only needed when the broker runs without mTLS (mqtt_users.json).
  username: config.mqtt.username,
  password: config.mqtt.password,
  clean: true,
  reconnectPeriod: config.mqtt.reconnectPeriodMs,
  connectTimeout: config.mqtt.connectTimeoutMs
};

var client = mqtt.connect('mqtts://' + mqttHost + ':' + mqttPort, options);
// Renews this clientId's certificate before it expires and reconnects with it
// (MQTT_RENEWAL_URL; app/config/certRenewal.js). The files stay in MQTT_CREDENTIALS_DIR.
var certRenewer = require('./app/config/certRenewal.js').startCertRenewal({
  clientId: clientId,
  files: { ca: config.mqtt.caFile, cert: config.mqtt.certFile, key: config.mqtt.keyFile },
  getClient: function () { return client; },
  optionsObjects: [options]
});
client.on('connect', function () {
  console.log('MQTT connected to ' + mqttHost + ':' + mqttPort + ' as ' + clientId);
  client.subscribe(subscribeTopics, { qos: config.mqtt.qos }, function (err, granted) {
    if (err) {
      console.error('MQTT subscribe failed:', err.message);
      return;
    }
    granted.filter(function (grant) { return grant.qos >= 128; }).forEach(function (grant) {
      // SUBACK 0x80: the broker refused this filter.
      console.error('MQTT subscribe rejected for ' + grant.topic + ': not allowed for ' + clientId + ' in mqtt_acl.json');
    });
  });
});

client.on('error', function (err) {
  console.error('MQTT error:', err.message);
  // CONNACK 4/5: retrying with the same credentials only counts as more
  // failures for the broker's brute-force protection.
  if (err.code === 4 || err.code === 5 || err.code === 134 || err.code === 135) {
    console.error('Broker rejected the credentials: check mqtt_device_certs.json for ' + clientId + '. Not retrying.' +
      (certRenewer ? ' Certificate state: ' + JSON.stringify(certRenewer.status()) : ''));
    client.end(true);
  }
});


client.on('message', function (topic, message,packet) {
  var payload = message.toString('utf-8');
  var parsedPayload = payload;

  try {
    parsedPayload = JSON.parse(payload);
  } catch (err) {
    // Keep non-JSON MQTT payloads as strings.
  }

  // {"co":6,"va":"<digits>"}: ASCON key announcement of old firmware (sent
  // unencrypted). The digits select the session key, so the message is not
  // stored (the raw packet would keep them too).
  if (parsedPayload && typeof parsedPayload === 'object' &&
      typeof parsedPayload.co === 'number' && parsedPayload.va !== undefined) {
    return;
  }

  blocks[activeBlock].memory.push({
    topic: topic.toString('utf-8'),
    content: {
      payload: parsedPayload,
      packet: packet
    },
    time: Date.now()
  });
});

function flushBlock(block) {
  if (block.status !== 'flushing' || block.memory.length === 0) {
    block.status = 'free';
    block.memory = [];
    return;
  }

  var batch = block.memory;
  SensorData.insertMany(batch, { ordered: false })
    .then(function () {
      block.memory = [];
      block.status = 'free';
    })
    .catch(function (err) {
      console.error('Could not save MQTT block:', err);
      if (isFatalDbError(err)) process.exit(1);
      setTimeout(function () {
        flushBlock(block);
      }, config.buffer.retryDelayMs);
    });
}

var flushTimer = setInterval(function () {
  var nextBlock = activeBlock === 0 ? 1 : 0;
  var currentBlock = blocks[activeBlock];

  if (blocks[nextBlock].status !== 'free') {
    return;
  }

  currentBlock.status = 'flushing';
  activeBlock = nextBlock;
  blocks[activeBlock].status = 'active';
  flushBlock(currentBlock);
}, config.buffer.flushIntervalMs);

// SIGINT / SIGTERM: stop receiving, write the buffered messages, close the database
// (releases the embedded engine's files / lock), then exit.
var stopping = false;
function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  console.log(signal + ' received: saving buffered MQTT messages before exit');
  clearInterval(flushTimer);
  client.end(false);

  var deadline = Date.now() + config.buffer.shutdownTimeoutMs;
  (function waitForFlushes() {
    var busy = blocks.some(function (block) { return block.status === 'flushing'; });
    if (busy && Date.now() < deadline) {
      setTimeout(waitForFlushes, 100);
      return;
    }
    var rest = blocks[activeBlock].memory;
    blocks[activeBlock].memory = [];
    var lost = blocks.reduce(function (count, block) {
      return count + (block.status === 'flushing' ? block.memory.length : 0);
    }, 0);
    var save = rest.length ? SensorData.insertMany(rest, { ordered: false }) : Promise.resolve();
    save.catch(function (err) {
      lost += rest.length;
      console.error('Could not save MQTT block:', err);
    }).then(function () {
      if (lost) console.error(lost + ' MQTT messages were not saved');
      return mongoose.disconnect();
    }).catch(function (err) {
      console.error('Database close failed:', err);
    }).then(function () {
      process.exit(lost ? 1 : 0);
    });
  })();
}
process.on('SIGINT', function () { shutdown('SIGINT'); });
process.on('SIGTERM', function () { shutdown('SIGTERM'); });
