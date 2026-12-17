'use strict';

/**
 * Configuration of LissenAndReply.js (MQTT -> database logger), read from the .env file.
 *
 * The logger runs as its own process, independent of index.js / server.js:
 *   - the env file is found next to this project (not in the current working directory),
 *     so "node /path/to/mqttClient/LissenAndReply.js", pm2 and systemd read the same file;
 *   - LOGGER_ENV_FILE selects another file (e.g. .env.logger), relative to mqttClient/;
 *   - variables already set in the environment win over the file (dotenv never overrides).
 *
 * This module must be required BEFORE require('mongoose'): the db-adapter mongoose shim
 * reads DB_DRIVER when it is first loaded.
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const envFile = path.resolve(ROOT, process.env.LOGGER_ENV_FILE || '.env');
const envLoaded = fs.existsSync(envFile);
if (envLoaded) require('dotenv').config({ path: envFile });
else if (process.env.LOGGER_ENV_FILE) {
  throw new Error(`[LissenAndReply] LOGGER_ENV_FILE not found: ${envFile}`);
}

const env = process.env;

function text(name, fallback) {
  const value = env[name];
  return value === undefined || value.trim() === '' ? fallback : value.trim();
}

function int(name, fallback, min, max) {
  const raw = text(name, undefined);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`[LissenAndReply] ${name} must be an integer from ${min} to ${max} (got "${raw}")`);
  }
  return value;
}

function list(name, fallback) {
  return text(name, fallback).split(',').map((item) => item.trim()).filter(Boolean);
}

// ---- database (db-adapter: DB_DRIVER selects MongoDB or an embedded engine) -------------
const driver = text('DB_DRIVER', 'mongodb').toLowerCase();
const database = text('APP_MONGO_TABLE', undefined);
if (!database) throw new Error('[LissenAndReply] APP_MONGO_TABLE (database name) is not set');

let uri;
if (driver === 'mongodb') {
  const host = text('APP_MONGO', undefined);
  const port = text('APP_MONGO_PORT', undefined);
  if (!host || !port) throw new Error('[LissenAndReply] DB_DRIVER=mongodb needs APP_MONGO and APP_MONGO_PORT');
  // Same connection string as app/config/mongoConfig.js (server.js).
  uri = `${host}:${port}/${database}`;
} else {
  // Embedded engines only use the database name; the data lives in DB_PATH.
  if (!text('DB_PATH', undefined)) throw new Error(`[LissenAndReply] DB_DRIVER=${driver} needs DB_PATH`);
  uri = `mongodb://embedded/${encodeURIComponent(database)}`;
}

// ---- MQTT broker (mqttBroker/MqttBroker1885.js, mutual TLS) -----------------------------
const clientId = text('MQTT_CLIENT_ID', 'iot_data_logger');
// This service's own credentials (tools/mqtt-enroll.js: ca.crt, client.crt,
// client.key). Never the broker / PKI certificate folder.
const credentialsDir = text('MQTT_CREDENTIALS_DIR', path.resolve(ROOT, 'credentials', 'mqtt'));

/** Connection string without password, for logs. */
function redact(value) {
  return String(value).replace(/\/\/([^:/@]+):([^@]*)@/, '//$1:***@');
}

module.exports = Object.freeze({
  redact,
  envFile: envLoaded ? envFile : null,
  db: Object.freeze({
    driver,
    database,
    uri,
    path: text('DB_PATH', undefined),
  }),
  mqtt: Object.freeze({
    host: text('MQTT_HOST', 'localhost'),
    port: int('MQTT_PORT', 1885, 1, 65535),
    clientId,
    // Topic filters allowed for this clientId by its broker ACL ('#' is refused).
    topics: list('MQTT_SUBSCRIBE_TOPICS', 'pub_c/+,devices/+/data,iot/power/#,iot/alert/#'),
    qos: int('LOGGER_MQTT_QOS', 1, 0, 2),
    caFile: text('MQTT_TLS_CA', text('MQTT_CA_CERT', path.join(credentialsDir, 'ca.crt'))),
    certFile: text('MQTT_TLS_CERT', text('MQTT_CLIENT_CERT', path.join(credentialsDir, 'client.crt'))),
    keyFile: text('MQTT_TLS_KEY', text('MQTT_CLIENT_KEY', path.join(credentialsDir, 'client.key'))),
    // Only needed when the broker runs without mTLS (mqtt_users.json).
    username: text('MQTT_USERNAME', undefined),
    password: text('MQTT_PASSWORD', undefined),
    reconnectPeriodMs: int('LOGGER_MQTT_RECONNECT_MS', 5000, 0, 3600000),
    connectTimeoutMs: int('LOGGER_MQTT_CONNECT_TIMEOUT_MS', 10000, 1000, 600000),
  }),
  buffer: Object.freeze({
    // Messages are kept in memory and written in one insertMany per interval.
    flushIntervalMs: int('LOGGER_FLUSH_INTERVAL_MS', 1000, 100, 600000),
    retryDelayMs: int('LOGGER_RETRY_DELAY_MS', 1000, 100, 600000),
    // On SIGINT / SIGTERM: time allowed to write the buffered messages before exiting.
    shutdownTimeoutMs: int('LOGGER_SHUTDOWN_TIMEOUT_MS', 10000, 0, 600000),
  }),
});
