'use strict';
// Account MQTTS certificate kept in MQTT_CERTS: issue, fetch again after login, rotate.
// Uses the real openssl PKI with a throwaway CA. The broker itself is not started.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const pki = require('../server/services/mqttPki.js');
const brokerFiles = require('../server/services/brokerFiles.js');
const { createAccountCredentials } = require('../server/services/deviceAccess/accountCredentials.js');

let hasOpenssl = true;
try { pki.runOpenSSL(['version']); } catch (_) { hasOpenssl = false; }

function setup() {
  const brokerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'broker-'));
  const certDir = path.join(brokerDir, 'certs');
  fs.mkdirSync(certDir);
  const key = path.join(certDir, 'ca.key');
  fs.writeFileSync(key, pki.runOpenSSL(['genpkey', '-algorithm', 'EC', '-pkeyopt', 'ec_paramgen_curve:P-256']));
  fs.writeFileSync(path.join(certDir, 'ca.crt'), pki.runOpenSSL(['req', '-x509', '-new', '-key', key, '-subj', '/CN=test-ca', '-days', '2']));
  const write = (name, value) => fs.writeFileSync(path.join(brokerDir, name), JSON.stringify(value));
  write('mqtt_device_certs.json', { devices: [] });
  write('mqtt_client_ids.json', { clients: [] });
  write('mqtt_acl.json', { rules: [] });
  const synced = [];
  const svc = createAccountCredentials({
    certDir, brokerDir, pki, brokerFiles,
    syncAccount: async (a) => { synced.push(a); return { synced: true }; },
    clientIdOf: (a) => 'acc_' + a,
    broker: { host: 'broker.local', port: 1885, protocol: 'mqtts' },
  });
  return { svc, brokerDir, synced };
}
const read = (dir, name) => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));

test('issue once, fetch again after login, key only on request, rotate', { skip: !hasOpenssl && 'openssl not installed' }, async () => {
  const { svc, brokerDir, synced } = setup();
  assert.deepEqual(svc.describe('customer_7'), { issued: false, clientId: 'acc_customer_7', broker: { host: 'broker.local', port: 1885, protocol: 'mqtts' } });

  const first = await svc.ensure('customer_7');
  assert.equal(first.created, true);
  assert.match(first.privateKey, /BEGIN PRIVATE KEY/);
  assert.equal(new crypto.X509Certificate(first.certificate).subject, 'CN=acc_customer_7');
  assert.equal(read(brokerDir, 'mqtt_device_certs.json').devices[0].fingerprint256, first.fingerprint256);
  assert.equal(read(brokerDir, 'mqtt_client_ids.json').clients[0].clientId, 'acc_customer_7');

  // a later login: same certificate, no key unless asked
  const status = svc.describe('customer_7');
  assert.equal(status.issued, true);
  assert.equal(status.fingerprint256, first.fingerprint256);
  assert.equal(status.privateKey, undefined);
  assert.ok(new Date(status.notAfter) > new Date());
  assert.equal(svc.describe('customer_7', { includeKey: true }).privateKey, first.privateKey);

  // ensure without rotate (e.g. second device paired) keeps it
  const again = await svc.ensure('customer_7');
  assert.equal(again.created, false);
  assert.equal(again.fingerprint256, first.fingerprint256);

  const rotated = await svc.ensure('customer_7', { rotate: true });
  assert.notEqual(rotated.fingerprint256, first.fingerprint256);
  const certs = read(brokerDir, 'mqtt_device_certs.json').devices;
  assert.equal(certs.length, 1);
  assert.equal(certs[0].fingerprint256, rotated.fingerprint256);
  assert.deepEqual(synced, ['customer_7', 'customer_7', 'customer_7']);
  assert.ok(!fs.readdirSync(path.join(brokerDir, 'certs')).some((f) => /\.(csr|ext)$/.test(f)));
});
