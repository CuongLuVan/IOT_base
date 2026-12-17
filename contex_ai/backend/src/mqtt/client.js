'use strict';
const fs = require('fs');
const path = require('path');
const config = require('../config');

// packages/mqtt-cert-renewer: standalone install or the monorepo copy.
function renewerPackage() {
  try { return require('iot-mqtt-cert-renewer'); } catch (e) {
    if (e.code !== 'MODULE_NOT_FOUND') throw e;
    return require(path.join(__dirname, '..', '..', '..', '..', 'packages', 'mqtt-cert-renewer'));
  }
}
const { sign } = require('../lib/canonical');

// MQTT bridge. mTLS (ECDSA P-256 cert for clientId "climate_backend"), credentials from env.
// If the broker rejects the certificate we stop for good (do not hammer it: brute-force lock).
function createMqtt(ctx) {
  const mqtt = require('mqtt');
  const c = config.mqtt;
  let client = null;
  let fatal = false;
  let renewer = null;

  // MQTT_RENEWAL_URL: renews this backend's certificate (MQTT_CLIENT_CERT / _KEY,
  // re-encrypted with MQTT_CLIENT_KEY_PASSPHRASE) before it expires, then reconnects.
  function startRenewal(opts) {
    if (renewer || !c.certPath || !c.keyPath || !c.caPath) return;
    const pkg = renewerPackage();
    const reconnect = pkg.mqttJsReconnect(() => client, { optionsObjects: [opts], log: console });
    renewer = pkg.renewerFromEnv({
      clientId: c.clientId,
      files: { ca: c.caPath, cert: c.certPath, key: c.keyPath },
      passphrase: c.keyPassphrase || null,
      onRenewed: async (creds) => { fatal = false; await reconnect(creds); },
      onStatus: (s) => ctx.bus.emit('mqtt_certificate', s),
      log: { info: (m) => ctx.log.info(m), warn: (m) => ctx.log.warn ? ctx.log.warn(m) : ctx.log.info(m), error: (m) => ctx.log.error(m) },
    });
    if (renewer) renewer.start();
  }

  function start() {
    const opts = {
      clientId: c.clientId, clean: true, reconnectPeriod: 5000, connectTimeout: 15000, rejectUnauthorized: true,
      ca: c.caPath ? fs.readFileSync(c.caPath) : undefined,
      cert: c.certPath ? fs.readFileSync(c.certPath) : undefined,
      key: c.keyPath ? fs.readFileSync(c.keyPath) : undefined,
      passphrase: c.keyPassphrase || undefined,
    };
    client = mqtt.connect(c.url, opts);
    startRenewal(opts);
    client.on('connect', () => {
      ctx.log.info('mqtt connected');
      const topics = [...c.telemetryTopics, c.acStatusTopic].filter(Boolean);
      client.subscribe(topics, { qos: 1 }, (err, granted) => {
        if (err) return ctx.log.error(`mqtt subscribe error ${err.message}`);
        (granted || []).filter((g) => g.qos === 128).forEach((g) => ctx.log.error(`mqtt subscribe DENIED by ACL: ${g.topic}`));
      });
      ctx.bus.emit('mqtt_status', { connected: true });
    });
    client.on('close', () => ctx.bus.emit('mqtt_status', { connected: false }));
    client.on('error', (e) => {
      ctx.log.error(`mqtt error ${e.message}`);
      if (/certificate|unauthorized|not authorized|bad user name/i.test(e.message)) { fatal = true; client.end(true); }
    });
    client.on('message', (topic, payload) => {
      ctx.dispatchMessage(topic, payload).catch((e) => ctx.log.error(`message ${topic}: ${e.message}`));
    });
    return client;
  }

  // Every publish carries timestamp+nonce (caller) and, if configured, keyId+signature.
  function publish(topic, payloadObj) {
    return new Promise((resolve, reject) => {
      if (!client || !client.connected) return reject(new Error('mqtt_not_connected'));
      const body = c.hmacSecret ? sign(payloadObj, c.hmacKeyId || c.clientId, c.hmacSecret) : payloadObj;
      client.publish(topic, JSON.stringify(body), { qos: 1, retain: false }, (err) => (err ? reject(err) : resolve()));
    });
  }
  return {
    start, publish, connected: () => Boolean(client && client.connected), isFatal: () => fatal,
    certificate: () => (renewer ? renewer.status() : null),
    stop: () => { if (renewer) renewer.stop(); if (client) client.end(true); },
  };
}
module.exports = { createMqtt };
