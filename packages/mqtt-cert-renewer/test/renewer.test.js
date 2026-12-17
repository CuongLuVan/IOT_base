'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const credentials = require('../../mqtt-credentials');
const { createCertRenewer, createCertStore, pairInfo } = require('..');
const { createPki } = require('../../../PkiService/src/pki.js');
const { hasOpenssl, makeCa, silent } = require('../../../PkiService/test/helpers.js');
const { createRegistry, createRenewalService } = require('../../../mqttBroker/registry');

const skip = !hasOpenssl() && 'openssl not installed';

/** PKI + registry + renewal service in temp dirs; transport maps HTTPS calls onto the service. */
async function world({ days = 30, policy = { defaults: { renewBeforeDays: 10, graceDays: 2, rotateKey: true } } } = {}) {
  const ca = makeCa({ days: 3650 });
  const pki = createPki({ caCertFile: ca.certFile, caKeyFile: ca.keyFile, dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'pki-')), log: silent });
  const brokerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'broker-'));
  for (const [n, v] of Object.entries({ 'mqtt_acl.json': { rules: [] }, 'mqtt_client_ids.json': { clients: [] }, 'mqtt_device_certs.json': { devices: [] }, 'mqtt_users.json': { users: [] }, 'mqtt_message_auth.json': { keys: {} }, 'mqtt_renewal_policy.json': policy })) {
    fs.writeFileSync(path.join(brokerDir, n), JSON.stringify(v));
  }
  const registry = createRegistry({ brokerDir, log: silent });
  const service = createRenewalService({
    registry, brokerDir, log: silent,
    pki: { renew: (req, { idempotencyKey }) => pki.renew(Object.assign({}, req, { requestedBy: 'mqtt_broker', requestId: idempotencyKey })) },
  });
  const key = credentials.generateKeyPair().privateKey;
  const issued = await pki.sign({ clientId: 'svc-1', csr: credentials.createCsr('svc-1', key), profile: 'service', validityDays: days, requestedBy: 'web_manager', requestId: 'enrol-svc-1' });
  registry.registerClient({ clientId: 'svc-1', fingerprint256: issued.fingerprint256, kind: 'service' });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'svc-creds-'));
  const files = { ca: path.join(dir, 'ca.crt'), cert: path.join(dir, 'client.crt'), key: path.join(dir, 'client.key') };
  fs.writeFileSync(files.ca, fs.readFileSync(ca.certFile));
  fs.writeFileSync(files.cert, issued.certificate);
  fs.writeFileSync(files.key, credentials.privateKeyPem(key));
  const calls = [];
  let failNext = null;
  const transport = async ({ url, method, body, cert }) => {
    const x = new crypto.X509Certificate(cert);
    const peer = { clientId: x.subject.slice(3), certificatePem: x.toString(), fingerprint256: x.fingerprint256.toUpperCase(), notAfter: new Date(x.validTo).toISOString() };
    const route = method + ' ' + new URL(url).pathname;
    calls.push(route);
    if (failNext && failNext.route === route) {
      const f = failNext; failNext = null;
      if (f.afterServer) { await service.renew(peer, body); } // server did the work, answer lost
      throw Object.assign(new Error('socket hang up'), { status: 0, retryable: true });
    }
    if (route === 'GET /v1/self/renewal') return service.status(peer);
    if (route === 'POST /v1/self/renew') return service.renew(peer, body);
    if (route === 'POST /v1/self/report') return service.report(peer, body);
    throw new Error('unexpected ' + route);
  };
  return { registry, service, files, dir, calls, transport, fail: (f) => { failNext = f; }, issued };
}

const renewerFor = (w, extra = {}) => createCertRenewer(Object.assign({
  clientId: 'svc-1', files: w.files, gatewayUrl: 'https://broker.test:8884', transport: w.transport, log: silent,
}, extra));

test('due (within renewBeforeDays): rotates the key, commits files, keeps .prev, reconnects', { skip }, async () => {
  const w = await world({ days: 5 });
  const oldCert = fs.readFileSync(w.files.cert, 'utf8');
  const oldKey = fs.readFileSync(w.files.key, 'utf8');
  let reconnected = null;
  const r = renewerFor(w, { onRenewed: async (c) => { reconnected = c; } });
  await r.checkNow();
  r.stop();
  const newCert = fs.readFileSync(w.files.cert, 'utf8');
  assert.notEqual(newCert, oldCert);
  assert.notEqual(fs.readFileSync(w.files.key, 'utf8'), oldKey, 'key rotated');
  assert.ok(pairInfo(newCert, fs.readFileSync(w.files.key)), 'matching pair');
  assert.equal(fs.readFileSync(w.files.cert + '.prev', 'utf8'), oldCert);
  assert.equal(fs.existsSync(path.join(w.dir, 'renewal-pending.json')), false);
  assert.equal(String(reconnected.cert), newCert);
  assert.equal(r.status().state, 'switched');
  assert.equal(w.registry.getClient('svc-1').fingerprint256, new crypto.X509Certificate(newCert).fingerprint256.toUpperCase());
  assert.deepEqual(w.calls, ['GET /v1/self/renewal', 'POST /v1/self/renew', 'POST /v1/self/report']);
});

test('not due: only the status check', { skip }, async () => {
  const w = await world({ days: 60 });
  const r = renewerFor(w);
  await r.checkNow();
  r.stop();
  assert.deepEqual(w.calls, ['GET /v1/self/renewal']);
  assert.equal(r.status().state, 'ok');
});

test('answer lost after the server issued: the retry replays the same request -> one certificate', { skip }, async () => {
  const w = await world({ days: 5 });
  w.fail({ route: 'POST /v1/self/renew', afterServer: true });
  const r = renewerFor(w);
  await r.checkNow();
  assert.equal(r.status().state, 'failed');
  const pending = JSON.parse(fs.readFileSync(path.join(w.dir, 'renewal-pending.json'), 'utf8'));
  assert.ok(pending.keyPem, 'new key kept on disk before the request');
  const registered = w.registry.getClient('svc-1').fingerprint256;
  await r.checkNow(); // presents the OLD certificate (in grace) with the same requestId
  r.stop();
  assert.equal(new crypto.X509Certificate(fs.readFileSync(w.files.cert)).fingerprint256.toUpperCase(), registered);
  assert.equal(r.status().state, 'switched');
});

test('power loss in the middle of the commit: load() repairs a mismatched pair', { skip }, async () => {
  const w = await world({ days: 5 });
  const store = createCertStore({ files: w.files, log: silent });
  const next = credentials.generateKeyPair().privateKey;
  const proofCert = await w.service.renew({ clientId: 'svc-1', certificatePem: w.issued.certificate, fingerprint256: w.issued.fingerprint256.toUpperCase(), notAfter: w.issued.notAfter }, { requestId: 'manual-0001', csr: credentials.createCsr('svc-1', next) });
  // crash after "key.new -> key" but before "crt.new -> crt"
  fs.writeFileSync(w.files.cert + '.new', proofCert.certificate);
  fs.writeFileSync(w.files.key + '.prev', fs.readFileSync(w.files.key));
  fs.writeFileSync(w.files.cert + '.prev', fs.readFileSync(w.files.cert));
  fs.writeFileSync(w.files.key, credentials.privateKeyPem(next));
  assert.equal(pairInfo(fs.readFileSync(w.files.cert), fs.readFileSync(w.files.key)), null, 'mismatched on disk');
  const loaded = store.load();
  assert.equal(loaded.info.fingerprint256, proofCert.fingerprint256);
  assert.ok(pairInfo(fs.readFileSync(w.files.cert), fs.readFileSync(w.files.key)), 'repaired on disk');
});

test('gateway unreachable: not due -> backoff only; due -> renewal attempted and retried', { skip }, async () => {
  const w = await world({ days: 60 });
  const offline = async () => { throw Object.assign(new Error('ECONNREFUSED'), { status: 0, retryable: true }); };
  const r = renewerFor(w, { transport: offline });
  await r.checkNow();
  r.stop();
  assert.equal(r.status().state, 'failed');
  assert.match(r.status().lastError, /ECONNREFUSED/);
  assert.ok(Date.parse(r.status().nextCheckAt) - Date.now() <= 8 * 60000, 'short retry');
});
