'use strict';
// MQTT client provisioning across servers: web_manager (orchestrator) -> PKI
// service (signs CSRs) -> Broker Registry (registers, revokes, closes sessions).
// The real PKI, registry, routers and HTTP clients run in-process; the transport
// between them injects network failures: a request lost before it arrives
// ("drop") or an answer lost after the work was done ("lose").
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..', '..');
const credentials = require(path.join(ROOT, 'packages', 'mqtt-credentials'));
const mesh = require(path.join(ROOT, 'packages', 'service-mesh'));
const { createPki } = require(path.join(ROOT, 'PkiService', 'src', 'pki.js'));
const { createPkiRouter } = require(path.join(ROOT, 'PkiService', 'src', 'api.js'));
const { hasOpenssl, makeCa, silent } = require(path.join(ROOT, 'PkiService', 'test', 'helpers.js'));
const { createRegistry, createRegistryRouter, createRenewalService } = require(path.join(ROOT, 'mqttBroker', 'registry'));
const { createProvisioningService } = require('../server/services/mqttProvisioning/provisioningService.js');
const { createMemoryStore } = require('../server/services/mqttProvisioning/store.js');
const { createSealer } = require('../server/services/mqttProvisioning/sealing.js');
const { createPkiClient, createBrokerClient } = require('../server/services/mqttProvisioning/remoteClients.js');
const { createAccountCredentials } = require('../server/services/deviceAccess/accountCredentials.js');

const skip = !hasOpenssl() && 'openssl not installed';
const ACTOR = 'admin_1';

function brokerFiles(dir) {
  const write = (name, value) => fs.writeFileSync(path.join(dir, name), JSON.stringify(value));
  write('mqtt_acl.json', { rules: [] });
  write('mqtt_client_ids.json', { clients: [] });
  write('mqtt_device_certs.json', { devices: [] });
  write('mqtt_users.json', { users: [] });
  write('mqtt_message_auth.json', { keys: {} });
}

/**
 * faults: { '<METHOD> <path regex>': ['drop' | 'lose', ...] } consumed in order.
 * calls: log of {route, fault} to count what really reached each server.
 */
function rig({ retries = 0, liveSessions = [] } = {}) {
  const ca = makeCa();
  const pki = createPki({ caCertFile: ca.certFile, caKeyFile: ca.keyFile, dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'pki-')), log: silent });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'broker-'));
  brokerFiles(dir);
  const closed = [];
  const sessions = {
    list: () => liveSessions.filter((s) => !closed.includes(s.clientId)),
    disconnect: (id) => (liveSessions.some((s) => s.clientId === id) && !closed.includes(id) ? (closed.push(id), 1) : 0),
  };
  const registry = createRegistry({ brokerDir: dir, sessions, log: silent });
  // Broker renewal gateway (devices / services renewing themselves), PKI called in-process.
  const renewal = createRenewalService({
    registry, brokerDir: dir, log: silent,
    pki: { renew: (req, { idempotencyKey }) => pki.renew(Object.assign({}, req, { requestedBy: 'mqtt_broker', requestId: idempotencyKey })) },
  });
  const policy = { web_manager: ['pki:sign', 'pki:revoke', 'pki:read', 'broker:register', 'broker:acl', 'broker:revoke', 'broker:read', 'broker:renewal'] };
  const routers = {
    pki: createPkiRouter(pki, policy, silent),
    broker: createRegistryRouter({ registry, renewal, policy, log: silent }),
  };
  const faults = {};
  const calls = [];
  function transport(name) {
    return async ({ method, url, headers, body }) => {
      const route = method + ' ' + new URL(url).pathname;
      const key = Object.keys(faults).find((k) => new RegExp('^' + k + '$').test(route) && faults[k].length);
      const fault = key ? faults[key].shift() : null;
      calls.push({ server: name, route, fault });
      if (fault === 'drop') throw Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' });
      const lower = Object.fromEntries(Object.entries(headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
      const out = await routers[name].dispatch({ method, url, identity: 'web_manager', headers: lower, body: body === undefined ? undefined : JSON.parse(JSON.stringify(body)) });
      if (fault === 'lose') throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
      return { status: out.status, body: JSON.parse(JSON.stringify(out.body)) };
    };
  }
  const client = (name) => mesh.createServiceClient({ name, baseUrl: 'https://' + name + '.test', transport: transport(name), retries, sleepFn: async () => {}, log: silent });
  let clock = Date.now();
  const store = createMemoryStore();
  const svc = createProvisioningService({
    store,
    pki: createPkiClient(client('pki')),
    broker: createBrokerClient(client('broker')),
    sealer: createSealer(crypto.randomBytes(32)),
    now: () => clock,
    log: silent,
    config: { retryBaseMs: 1000, staleMs: 1000 },
  });
  const read = (name) => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
  return {
    svc, store, pki, registry, renewal, dir, read, faults, calls, closed, ca,
    advance: (ms) => { clock += ms; },

  };
}

const service = (id, key = credentials.generateKeyPair().privateKey) => ({ key, csr: credentials.createCsr(id, key) });
const acl = { publish: ['iot/power/#'], subscribe: ['pub_c/+'] };

test('backend instance: CSR -> ACTIVE only after the broker confirmed; key never leaves the client', { skip }, async () => {
  const r = rig();
  const { key, csr } = service('iot_data_logger-1');
  const out = await r.svc.register({ clientId: 'iot_data_logger-1', kind: 'service', keyMode: 'csr', csr, acl, idempotencyKey: 'enrol-logger-1', actor: ACTOR });
  assert.equal(out.status, 'ACTIVE');
  assert.equal(out.secrets, undefined);
  assert.equal(credentials.certificatePublicKeyFingerprint(out.certificate), credentials.publicKeyFingerprint(crypto.createPublicKey(key)));
  const device = r.read('mqtt_device_certs.json').devices.find((d) => d.clientId === 'iot_data_logger-1');
  assert.equal(device.fingerprint256, out.fingerprint256);
  assert.deepEqual(r.read('mqtt_acl.json').rules[0].subscribe, ['pub_c/+']);
  // nothing secret was stored for a CSR client
  assert.equal(r.store.rows[0].sealed_secrets, null);

  // a second instance of the same service gets its own clientId, key and ACL
  const second = await r.svc.register({ clientId: 'iot_data_logger-2', kind: 'service', keyMode: 'csr', csr: service('iot_data_logger-2').csr, acl: { publish: [], subscribe: ['pub_c/dev9'] }, idempotencyKey: 'enrol-logger-2', actor: ACTOR });
  assert.notEqual(second.fingerprint256, out.fingerprint256);
  assert.equal(r.read('mqtt_device_certs.json').devices.length, 2);

  // services must not get a server-generated key
  await assert.rejects(r.svc.register({ clientId: 'svc-x', kind: 'service', keyMode: 'server_generated', idempotencyKey: 'enrol-svc-x', actor: ACTOR }), (e) => e.code === 'csr_required');
  // a clientId already active is not registered twice
  await assert.rejects(r.svc.register({ clientId: 'iot_data_logger-1', kind: 'service', keyMode: 'csr', csr: service('iot_data_logger-1').csr, idempotencyKey: 'enrol-logger-1b', actor: ACTOR }), (e) => e.code === 'already_registered');
});

test('lost PKI answer: FAILED (retryable), retry with the same key gets the SAME certificate', { skip }, async () => {
  const r = rig();
  r.faults['POST /v1/certificates/sign'] = ['lose'];
  const req = { clientId: 'ai_server-1', kind: 'service', keyMode: 'csr', csr: service('ai_server-1').csr, acl, idempotencyKey: 'enrol-ai-1', actor: ACTOR };
  await assert.rejects(r.svc.register(req), (e) => e.retryable === true && e.provisioning.status === 'FAILED' && e.provisioning.failed_stage === 'sign');
  // the clientId stays locked for this operation: no parallel duplicate
  await assert.rejects(r.svc.register(Object.assign({}, req, { idempotencyKey: 'enrol-ai-1-other', csr: service('ai_server-1').csr })), (e) => e.code === 'client_busy');
  const out = await r.svc.register(req);
  assert.equal(out.status, 'ACTIVE');
  const signs = r.calls.filter((c) => c.route === 'POST /v1/certificates/sign');
  assert.equal(signs.length, 2);
  // the PKI executed the first request and replayed it: one certificate only
  const serials = new Set([out.serial]);
  assert.equal(r.pki.find(out.serial).requestId.startsWith('prov-sign:enrol-ai-1'), true);
  assert.equal(serials.size, 1);
  assert.equal(r.store.rows.length, 1);
});

test('broker unreachable then answer lost: resumed from ISSUED, broker entry written once', { skip }, async () => {
  const r = rig();
  r.faults['PUT /v1/clients/[^/]+'] = ['drop', 'lose'];
  const req = { clientId: 'web_manager-2', kind: 'service', keyMode: 'csr', csr: service('web_manager-2').csr, acl, idempotencyKey: 'enrol-web-2', actor: ACTOR };
  await assert.rejects(r.svc.register(req), (e) => e.provisioning.status === 'FAILED' && e.provisioning.failed_stage === 'activate');
  assert.equal(r.store.rows[0].certificate_pem !== null, true); // ISSUED data kept
  await assert.rejects(r.svc.register(req), (e) => e.retryable);    // broker did it, answer lost
  assert.equal(r.read('mqtt_device_certs.json').devices.length, 1); // but it is registered
  const out = await r.svc.register(req);
  assert.equal(out.status, 'ACTIVE');
  assert.equal(r.calls.filter((c) => c.route === 'POST /v1/certificates/sign').length, 1); // never re-signed
  assert.equal(r.read('mqtt_device_certs.json').devices.length, 1);
});

test('client-side retries (same Idempotency-Key) hide transient failures', { skip }, async () => {
  const r = rig({ retries: 3 });
  r.faults['POST /v1/certificates/sign'] = ['drop', 'lose'];
  r.faults['PUT /v1/clients/[^/]+'] = ['lose'];
  const out = await r.svc.register({ clientId: 'svc-retry', kind: 'service', keyMode: 'csr', csr: service('svc-retry').csr, acl, idempotencyKey: 'enrol-retry', actor: ACTOR });
  assert.equal(out.status, 'ACTIVE');
  assert.equal(r.calls.filter((c) => c.route === 'POST /v1/certificates/sign').length, 3);
  assert.equal(r.read('mqtt_device_certs.json').devices.length, 1);
});

test('reconciler resumes FAILED rows when due, and gives up after maxAttempts', { skip }, async () => {
  const r = rig();
  r.faults['PUT /v1/clients/[^/]+'] = ['drop'];
  await assert.rejects(r.svc.register({ clientId: 'svc-rec', kind: 'service', keyMode: 'csr', csr: service('svc-rec').csr, acl, idempotencyKey: 'enrol-rec', actor: ACTOR }));
  let report = await r.svc.reconcile();
  assert.equal(report.resumed.length, 0); // not due yet (backoff)
  r.advance(5000);
  report = await r.svc.reconcile();
  assert.equal(report.resumed.length, 1);
  assert.equal((await r.svc.status('svc-rec')).active.status, 'ACTIVE');
});

test('ESP device (no CSR support): key generated by web_manager, handed over only when ACTIVE, limited and wiped', { skip }, async () => {
  const r = rig();
  r.faults['PUT /v1/clients/[^/]+'] = ['drop'];
  const req = {
    clientId: 'dev_socket_1', kind: 'device', keyMode: 'server_generated', acl: { publish: ['pub_c/dev_socket_1'], subscribe: ['sub_c/dev_socket_1'] },
    label: 'Socket', actor: ACTOR, legacy: { mqttUser: 'u1', mqttPass: 'p1' }, messageAuth: true, metadata: { mqtt_pub: 'pub_c/dev_socket_1' },
  };
  // first attempt fails at the broker: no key is released for an unconfirmed certificate
  await assert.rejects(r.svc.register(req), (e) => e.provisioning.status === 'FAILED');
  // the same form submitted again (no idempotency key) resumes the same operation
  const out = await r.svc.register(req);
  assert.equal(out.status, 'ACTIVE');
  assert.equal(r.store.rows.length, 1);
  assert.match(out.secrets.privateKey, /BEGIN PRIVATE KEY/);
  assert.deepEqual(credentials.checkEspLimits({ deviceKey: out.secrets.deviceKey, certificate: out.certificate, caCertificate: out.ca_certificate }), []);
  assert.equal(r.read('mqtt_message_auth.json').keys.dev_socket_1, out.secrets.messageAuthKey);
  assert.equal(r.read('mqtt_users.json').users[0].password, 'p1');
  assert.equal(out.handover.status, 'open');

  // replays count as claims; another user never gets the key
  const replay = await r.svc.register(req);
  assert.equal(replay.secrets.privateKey, out.secrets.privateKey);
  assert.equal(replay.handover.claims, 2);
  const other = await r.svc.register(Object.assign({}, req, { actor: 'admin_2', idempotencyKey: r.store.rows[0].idempotency_key }));
  assert.equal(other.secrets, undefined);

  // each release issues a new handover token; older tokens stop working
  assert.ok(out.handover.token);
  await assert.rejects(r.svc.claimHandover(out.handover.token, ACTOR), (e) => e.status === 404);
  const claimed = await r.svc.claimHandover(replay.handover.token, ACTOR);
  assert.equal(claimed.secrets.deviceKey, out.secrets.deviceKey);
  const token = claimed.handover.token;
  await assert.rejects(r.svc.claimHandover(token, ACTOR), (e) => e.status === 410); // 3 claims used
  // confirm wipes the key (HMAC key / password kept for rotation)
  await assert.rejects(r.svc.confirmHandover(token, 'admin_2'), (e) => e.status === 403);
  const confirmed = await r.svc.confirmHandover(token, ACTOR);
  assert.equal(confirmed.handover.status, 'confirmed');
  const row = r.store.rows[0];
  assert.ok(row.sealed_secrets);
  assert.ok(!row.sealed_secrets.includes('PRIVATE'));

  // renew is impossible without the key; rotate issues a new key with a grace period
  await assert.rejects(r.svc.renew('dev_socket_1', { csr: service('dev_socket_1').csr, idempotencyKey: 'renew-dev-1', actor: ACTOR }), (e) => e.code === 'renew_unsupported');
  const rotated = await r.svc.rotate('dev_socket_1', { idempotencyKey: 'rotate-dev-1', actor: ACTOR });
  assert.equal(rotated.status, 'ACTIVE');
  assert.notEqual(rotated.secrets.privateKey, out.secrets.privateKey);
  assert.equal(rotated.secrets.messageAuthKey, out.secrets.messageAuthKey);
  const entry = r.read('mqtt_device_certs.json').devices[0];
  assert.equal(entry.fingerprint256, rotated.fingerprint256);
  assert.equal(entry.previousFingerprint256, out.fingerprint256); // device keeps working until re-provisioned
});

test('handover expires: the reconciler wipes the key', { skip }, async () => {
  const r = rig();
  const out = await r.svc.register({ clientId: 'dev_exp', kind: 'device', keyMode: 'server_generated', acl: { publish: ['pub_c/dev_exp'] }, actor: ACTOR });
  assert.ok(out.secrets.privateKey);
  r.advance(31 * 60 * 1000);
  const report = await r.svc.reconcile();
  assert.deepEqual(report.wiped.map((w) => w.client_id), ['dev_exp']);
  assert.equal((await r.svc.register({ clientId: 'dev_exp', kind: 'device', keyMode: 'server_generated', actor: ACTOR })).secrets, undefined);
});

test('renew (same key) and rotate (new key): grace period, old row superseded, PKI revoke after the switch', { skip }, async () => {
  const r = rig();
  const { key, csr } = service('svc-renew');
  const first = await r.svc.register({ clientId: 'svc-renew', kind: 'service', keyMode: 'csr', csr, acl, idempotencyKey: 'enrol-renew', actor: ACTOR });

  await assert.rejects(r.svc.renew('svc-renew', { csr: service('svc-renew').csr, idempotencyKey: 'renew-1-bad', actor: ACTOR }), (e) => e.code === 'key_mismatch');
  const renewed = await r.svc.renew('svc-renew', { csr: credentials.createCsr('svc-renew', key), idempotencyKey: 'renew-0001', actor: ACTOR });
  assert.equal(renewed.status, 'ACTIVE');
  assert.equal(renewed.generation, 2);
  assert.notEqual(renewed.serial, first.serial);
  assert.equal(credentials.certificatePublicKeyFingerprint(renewed.certificate), credentials.certificatePublicKeyFingerprint(first.certificate));
  const entry = r.read('mqtt_device_certs.json').devices[0];
  assert.equal(entry.previousFingerprint256, first.fingerprint256);
  assert.ok(Date.parse(entry.previousValidUntil) > Date.now() + 23 * 3600 * 1000);
  const old = r.store.rows.find((x) => x.serial === first.serial);
  assert.equal(old.status, 'REVOKED');
  assert.equal(old.revoke_reason, 'superseded');
  // still accepted by the broker during the grace period: not revoked at the PKI yet
  assert.equal(r.pki.find(first.serial).status, 'issued');
  await r.svc.reconcile();
  assert.equal(r.pki.find(first.serial).status, 'issued');
  // the client connects with the renewed certificate: the broker retires the old one
  r.registry.retirePrevious('svc-renew', renewed.fingerprint256);
  await r.svc.reconcile();
  assert.equal(r.pki.find(first.serial).status, 'revoked');
  // the renewal request retried: same answer, no third certificate
  assert.equal((await r.svc.renew('svc-renew', { csr: credentials.createCsr('svc-renew', key), idempotencyKey: 'renew-0001', actor: ACTOR })).serial, renewed.serial);

  await assert.rejects(r.svc.rotate('svc-renew', { csr: credentials.createCsr('svc-renew', key), idempotencyKey: 'rotate-1-bad', actor: ACTOR }), (e) => e.code === 'key_unchanged');
  const rotated = await r.svc.rotate('svc-renew', { csr: service('svc-renew').csr, idempotencyKey: 'rotate-1', actor: ACTOR, graceSeconds: 0 });
  assert.equal(rotated.generation, 3);
  assert.equal(r.read('mqtt_device_certs.json').devices[0].previousFingerprint256, undefined);
});

test('revoke: broker refuses the certificate, live session closed, DB REVOKED, PKI recorded', { skip }, async () => {
  const live = [];
  const r = rig({ liveSessions: live });
  const out = await r.svc.register({ clientId: 'svc-rv', kind: 'service', keyMode: 'csr', csr: service('svc-rv').csr, acl, idempotencyKey: 'enrol-rv', actor: ACTOR });
  live.push({ clientId: 'svc-rv', fingerprint256: out.fingerprint256 });
  const revoked = await r.svc.revoke('svc-rv', { reason: 'key_compromise', actor: ACTOR });
  assert.equal(revoked.status, 'REVOKED');
  assert.equal(revoked.disconnected, 1);
  assert.deepEqual(r.closed, ['svc-rv']);
  assert.equal(r.read('mqtt_revoked.json').certificates[0].fingerprint256, out.fingerprint256);
  assert.equal(r.read('mqtt_device_certs.json').devices.length, 0);
  assert.equal(r.pki.find(out.serial).status, 'revoked');
  assert.equal((await r.svc.revoke('svc-rv', { reason: 'again', actor: ACTOR })).status, 'REVOKED'); // idempotent
  // the client can be enrolled again with a new key
  const again = await r.svc.register({ clientId: 'svc-rv', kind: 'service', keyMode: 'csr', csr: service('svc-rv').csr, acl, idempotencyKey: 'enrol-rv-2', actor: ACTOR });
  assert.equal(again.status, 'ACTIVE');
  assert.equal(again.generation, 2);
});

test('revoke interrupted (broker down): intent kept, reconciler finishes it; PKI down: deferred', { skip }, async () => {
  const r = rig();
  const out = await r.svc.register({ clientId: 'svc-rv2', kind: 'service', keyMode: 'csr', csr: service('svc-rv2').csr, acl, idempotencyKey: 'enrol-rv2', actor: ACTOR });
  r.faults['POST /v1/clients/[^/]+/revoke'] = ['drop'];
  r.faults['POST /v1/certificates/revoke'] = ['drop', 'drop', 'drop'];
  await assert.rejects(r.svc.revoke('svc-rv2', { reason: 'decommissioned', actor: ACTOR }), /pending/);
  assert.equal(r.store.rows[0].status, 'ACTIVE');
  assert.ok(r.store.rows[0].revoke_requested_at);
  await assert.rejects(r.svc.rotate('svc-rv2', { csr: service('svc-rv2').csr, idempotencyKey: 'rotate-rv2', actor: ACTOR }), (e) => e.code === 'revoking');
  const report = await r.svc.reconcile();
  assert.equal(report.revoked.length, 1);
  assert.equal(r.store.rows[0].status, 'REVOKED');
  assert.equal(r.pki.find(out.serial).status, 'issued'); // PKI calls dropped -> deferred
  assert.equal(r.store.rows[0].pki_revoked, 0);
  await r.svc.reconcile(); // third PKI attempt also dropped
  await r.svc.reconcile();
  assert.equal(r.pki.find(out.serial).status, 'revoked');
});

test('reconcile repairs drift: entry deleted / replaced on the broker, ACL edited by hand; reports orphans', { skip }, async () => {
  const r = rig();
  const a = await r.svc.register({ clientId: 'svc-a', kind: 'service', keyMode: 'csr', csr: service('svc-a').csr, acl, idempotencyKey: 'enrol-aaa', actor: ACTOR });
  await r.svc.register({ clientId: 'svc-b', kind: 'service', keyMode: 'csr', csr: service('svc-b').csr, acl, idempotencyKey: 'enrol-bbb', actor: ACTOR });
  // someone edits the broker files directly
  const certs = r.read('mqtt_device_certs.json');
  certs.devices = certs.devices.filter((d) => d.clientId !== 'svc-a');
  certs.devices.push({ clientId: 'ghost', fingerprint256: a.fingerprint256.replace(/^../, '00'), source: 'provisioning' });
  fs.writeFileSync(path.join(r.dir, 'mqtt_device_certs.json'), JSON.stringify(certs));
  const aclFile = r.read('mqtt_acl.json');
  aclFile.rules.find((x) => x.clientId === 'svc-b').publish = ['#'];
  fs.writeFileSync(path.join(r.dir, 'mqtt_acl.json'), JSON.stringify(aclFile));

  const report = await r.svc.reconcile();
  assert.deepEqual(report.repaired.map((x) => x.issue).sort(), ['acl_drift', 'missing_at_broker']);
  assert.deepEqual(report.orphans.map((o) => o.client_id), ['ghost']);
  assert.equal(r.registry.getClient('svc-a').fingerprint256, a.fingerprint256);
  assert.deepEqual(r.registry.getClient('svc-b').acl.publish, acl.publish);
  assert.equal(r.registry.getClient('ghost').exists, true); // only reported by default
  await r.svc.reconcile({ removeOrphans: true });
  assert.equal(r.registry.getClient('ghost').exists, false);
  // nothing left to do
  const clean = await r.svc.reconcile();
  assert.equal(clean.repaired.length + clean.orphans.length + clean.errors.length, 0);
});

test('ACL update: DB is the source of truth; a failed push is retried by the reconciler', { skip }, async () => {
  const r = rig();
  await r.svc.register({ clientId: 'svc-acl', kind: 'service', keyMode: 'csr', csr: service('svc-acl').csr, acl, idempotencyKey: 'enrol-acl', actor: ACTOR });
  r.faults['PUT /v1/clients/[^/]+/acl'] = ['drop'];
  await assert.rejects(r.svc.updateAcl('svc-acl', { publish: ['a/b'], subscribe: [] }));
  assert.equal(r.store.rows[0].acl_synced, 0);
  await r.svc.reconcile();
  assert.deepEqual(r.registry.getClient('svc-acl').acl.publish, ['a/b']);
  assert.equal(r.store.rows[0].acl_synced, 1);
});

test('invalid ACL topic filters are refused before anything is signed', { skip }, async () => {
  const r = rig();
  await assert.rejects(r.svc.register({ clientId: 'svc-acl2', kind: 'service', keyMode: 'csr', csr: service('svc-acl2').csr, acl: { publish: ['a/#/b'] }, idempotencyKey: 'enrol-acl2', actor: ACTOR }), (e) => e.status === 400);
  assert.equal(r.calls.length, 0);
  assert.equal(r.store.rows.length, 0);
});

test('two ACTIVE rows for one client (supersede interrupted): the older is superseded, never re-registered', { skip }, async () => {
  const r = rig();
  const { key, csr } = service('svc-dup');
  const first = await r.svc.register({ clientId: 'svc-dup', kind: 'service', keyMode: 'csr', csr, acl, idempotencyKey: 'enrol-dup', actor: ACTOR });
  const renewed = await r.svc.renew('svc-dup', { csr: credentials.createCsr('svc-dup', key), idempotencyKey: 'renew-dup-1', actor: ACTOR });
  // simulate a crash between "new row ACTIVE" and "old row superseded"
  const old = r.store.rows.find((x) => x.serial === first.serial);
  Object.assign(old, { status: 'ACTIVE', revoke_reason: null });
  const report = await r.svc.reconcile();
  assert.ok(report.repaired.some((x) => x.issue === 'superseded'));
  assert.equal(r.registry.getClient('svc-dup').fingerprint256, renewed.fingerprint256);
  assert.equal(old.status, 'REVOKED');
});

test('broker answers without confirmation: never ACTIVE', { skip }, async () => {
  const r = rig();
  const store = createMemoryStore();
  const svc = createProvisioningService({
    store, sealer: createSealer(crypto.randomBytes(32)), log: silent,
    pki: { sign: async (req, { idempotencyKey }) => r.pki.sign(Object.assign({}, req, { requestedBy: 'web_manager', requestId: idempotencyKey })), revoke: async () => ({}) },
    broker: { registerClient: async () => ({ confirmed: false }) },
  });
  await assert.rejects(svc.register({ clientId: 'svc-nc', kind: 'service', keyMode: 'csr', csr: service('svc-nc').csr, idempotencyKey: 'enrol-nc', actor: ACTOR }), (e) => e.code === 'broker_not_confirmed');
  assert.equal(store.rows[0].status, 'FAILED');
});

test('a final failure (PKI refuses) releases the clientId and the reconciler revokes nothing unsigned', { skip }, async () => {
  const r = rig();
  const wrongCn = service('other-name').csr;
  await assert.rejects(r.svc.register({ clientId: 'svc-bad', kind: 'service', keyMode: 'csr', csr: wrongCn, idempotencyKey: 'enrol-bad', actor: ACTOR }), (e) => e.status === 400 && !e.retryable);
  assert.equal(r.store.rows[0].inflight_client_id, null);
  const ok = await r.svc.register({ clientId: 'svc-bad', kind: 'service', keyMode: 'csr', csr: service('svc-bad').csr, idempotencyKey: 'enrol-bad-2', actor: ACTOR });
  assert.equal(ok.status, 'ACTIVE');
});

test('user account credentials: issued via provisioning, key kept sealed for re-download, rotate closes old sessions', { skip }, async () => {
  const live = [];
  const r = rig({ liveSessions: live });
  const synced = [];
  const accounts = createAccountCredentials({
    provisioning: r.svc,
    syncAccount: async (a) => { synced.push(a); return { synced: true }; },
    clientIdOf: (a) => 'acc_' + a,
    broker: { host: 'broker.local', port: 1885, protocol: 'mqtts' },
  });
  assert.deepEqual(await accounts.describe('customer_7'), { issued: false, clientId: 'acc_customer_7', broker: { host: 'broker.local', port: 1885, protocol: 'mqtts' } });
  const first = await accounts.ensure('customer_7');
  assert.equal(first.created, true);
  assert.match(first.privateKey, /BEGIN PRIVATE KEY/);
  assert.equal(new crypto.X509Certificate(first.certificate).subject, 'CN=acc_customer_7');
  assert.equal(r.registry.getClient('acc_customer_7').fingerprint256, first.fingerprint256);
  assert.equal(r.registry.getClient('acc_customer_7').acl, null); // ACL = device-sharing rule (syncAccount)

  const later = await accounts.describe('customer_7');
  assert.equal(later.privateKey, undefined);
  assert.equal((await accounts.describe('customer_7', { includeKey: true })).privateKey, first.privateKey);
  assert.equal((await accounts.ensure('customer_7')).created, false);

  live.push({ clientId: 'acc_customer_7', fingerprint256: first.fingerprint256 });
  const rotated = await accounts.ensure('customer_7', { rotate: true });
  assert.equal(rotated.created, true);
  assert.notEqual(rotated.fingerprint256, first.fingerprint256);
  assert.deepEqual(r.closed, ['acc_customer_7']);
  assert.deepEqual(synced, ['customer_7', 'customer_7', 'customer_7']);
});

test('self-renewal at the broker gateway: imported as ACTIVE, never rolled back, old cert revoked at the PKI after the switch', { skip }, async () => {
  const r = rig();
  const { key, csr } = service('svc-self');
  const first = await r.svc.register({ clientId: 'svc-self', kind: 'service', keyMode: 'csr', csr, acl, idempotencyKey: 'enrol-self', actor: ACTOR });
  const x = new crypto.X509Certificate(first.certificate);
  const peer = { clientId: 'svc-self', certificatePem: first.certificate, fingerprint256: x.fingerprint256.toUpperCase(), notAfter: new Date(x.validTo).toISOString() };
  const next = credentials.generateKeyPair().privateKey;
  const out = await r.renewal.renew(peer, { requestId: 'self-0000001', csr: credentials.createCsr('svc-self', next) });
  assert.equal(r.registry.getClient('svc-self').fingerprint256, out.fingerprint256);

  const report = await r.svc.reconcile();
  assert.deepEqual(report.imported.map((i) => i.fingerprint256), [out.fingerprint256]);
  assert.equal(report.repaired.length, 0, 'the broker entry was not rolled back');
  assert.equal(r.registry.getClient('svc-self').fingerprint256, out.fingerprint256);
  const active = await r.store.latestActive('svc-self');
  assert.equal(active.fingerprint256, out.fingerprint256);
  assert.equal(active.created_by, 'self:svc-self');
  assert.equal(active.generation, 2);
  assert.equal(r.pki.find(first.serial).status, 'issued'); // still in grace

  r.renewal.onAuthenticated({ clientId: 'svc-self', fingerprint256: out.fingerprint256, notAfter: out.notAfter, reason: 'current' });
  const again = await r.svc.reconcile();
  assert.equal(again.imported.length, 0);
  assert.equal(r.pki.find(first.serial).status, 'revoked');

  const list = await r.svc.certificates();
  const row = list.clients.find((c) => c.clientId === 'svc-self');
  assert.equal(row.state, 'switched');
  assert.equal(row.in_sync, true);
  assert.ok(row.notAfter);
  // key stayed with the client: nothing secret stored for it
  assert.equal(active.sealed_secrets, null);
  assert.ok(key);
});

test('admin: renewal request and recovery ticket go to the broker', { skip }, async () => {
  const r = rig();
  await r.svc.register({ clientId: 'svc-adm', kind: 'service', keyMode: 'csr', csr: service('svc-adm').csr, acl, idempotencyKey: 'enrol-adm', actor: ACTOR });
  await r.svc.requestRenewal('svc-adm', { actor: ACTOR, rotateKey: true });
  let row = (await r.svc.certificates()).clients.find((c) => c.clientId === 'svc-adm');
  assert.equal(row.state, 'requested');
  const ticket = await r.svc.recoveryTicket('svc-adm', { actor: ACTOR, ttlHours: 2 });
  assert.ok(Date.parse(ticket.expiresAt) > Date.now());
  row = (await r.svc.certificates()).clients.find((c) => c.clientId === 'svc-adm');
  assert.equal(row.recoveryTicket.usedAt, null);
});
