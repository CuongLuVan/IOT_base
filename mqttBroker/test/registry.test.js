'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createRegistry, createRegistryRouter, evaluatePeer, revokedSet } = require('../registry');

const silent = { warn() {}, info() {}, error() {}, log() {} };
const FP = (n) => Array.from({ length: 32 }, (_, i) => ((n * 7 + i) % 256).toString(16).padStart(2, '0').toUpperCase()).join(':');

function brokerDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'broker-'));
  const write = (name, value) => fs.writeFileSync(path.join(dir, name), JSON.stringify(value));
  write('mqtt_acl.json', { rules: [{ clientId: 'dev1', publish: ['pub_c/dev1'], subscribe: ['sub_c/dev1'] }, { clientId: 'web_manager', publish: ['sub_c/+'], subscribe: ['pub_c/+'] }] });
  write('mqtt_client_ids.json', { clients: [] });
  write('mqtt_device_certs.json', { devices: [] });
  write('mqtt_users.json', { users: [] });
  write('mqtt_message_auth.json', { keys: {} });
  return dir;
}
const read = (dir, name) => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));

/** Fake live sessions, like moscaSessions in MqttBroker1885.js. */
function sessions(list) {
  const closed = [];
  const reasons = [];
  return {
    closed,
    reasons,
    list: () => list.filter((s) => !closed.includes(s.clientId)),
    disconnect: (clientId, reason) => {
      if (!list.some((s) => s.clientId === clientId) || closed.includes(clientId)) return 0;
      closed.push(clientId);
      reasons.push(reason);
      return 1;
    },
  };
}

test('certPolicy: current, previous in grace, revoked, superseded, legacy', () => {
  const entry = { fingerprint256: FP(1), previousFingerprint256: FP(2), previousValidUntil: new Date(Date.now() + 1000).toISOString() };
  const revoked = revokedSet({ certificates: [{ fingerprint256: FP(3).toLowerCase() }] });
  assert.equal(evaluatePeer({ entry, revoked, peer: { fingerprint256: FP(1) } }).ok, true);
  assert.equal(evaluatePeer({ entry, revoked, peer: { fingerprint256: FP(2) } }).reason, 'previous_in_grace');
  assert.equal(evaluatePeer({ entry, revoked, peer: { fingerprint256: FP(2) }, now: Date.now() + 5000 }).reason, 'certificate_superseded');
  assert.equal(evaluatePeer({ entry: { fingerprint256: FP(3) }, revoked, peer: { fingerprint256: FP(3) } }).reason, 'certificate_revoked');
  assert.equal(evaluatePeer({ entry, revoked, peer: null }).ok, false);
  assert.equal(evaluatePeer({ entry: null, revoked, peer: { fingerprint256: FP(1) } }).reason, 'unknown_client');
  assert.equal(evaluatePeer({ entry: { subjectCN: 'dev9' }, revoked, peer: { fingerprint256: FP(9), subjectCN: 'dev9' } }).ok, true);
  assert.equal(evaluatePeer({ entry: { fingerprint256: FP(1), subjectCN: 'dev9' }, revoked, peer: { fingerprint256: FP(9), subjectCN: 'dev9' } }).ok, false);
});

test('register: writes cert, client id, ACL, HMAC key, legacy user; answer is read back from disk', () => {
  const dir = brokerDir();
  const reg = createRegistry({ brokerDir: dir, log: silent });
  const out = reg.registerClient({ clientId: 'dev2', fingerprint256: FP(1).toLowerCase(), acl: { publish: ['pub_c/dev2'], subscribe: ['sub_c/dev2'] }, label: 'Socket', username: 'u2', password: 'p2', messageAuthKey: 'ab'.repeat(32), generation: 1 });
  assert.equal(out.confirmed, true);
  assert.equal(out.fingerprint256, FP(1));
  assert.ok(out.configVersion);
  assert.equal(read(dir, 'mqtt_device_certs.json').devices[0].source, 'provisioning');
  assert.deepEqual(read(dir, 'mqtt_acl.json').rules.find((r) => r.clientId === 'dev2').publish, ['pub_c/dev2']);
  assert.equal(read(dir, 'mqtt_message_auth.json').keys.dev2, 'ab'.repeat(32));
  assert.equal(read(dir, 'mqtt_users.json').users[0].username, 'u2');
  // same request again (retry): no duplicate entries
  reg.registerClient({ clientId: 'dev2', fingerprint256: FP(1), acl: { publish: ['pub_c/dev2'], subscribe: ['sub_c/dev2'] } });
  assert.equal(read(dir, 'mqtt_device_certs.json').devices.length, 1);
  assert.equal(read(dir, 'mqtt_acl.json').rules.filter((r) => r.clientId === 'dev2').length, 1);

  assert.throws(() => reg.registerClient({ clientId: 'bad/id', fingerprint256: FP(1) }), /clientId/);
  assert.throws(() => reg.registerClient({ clientId: 'dev3', fingerprint256: 'nope' }), /fingerprint/);
  assert.throws(() => reg.registerClient({ clientId: 'dev3', fingerprint256: FP(4), acl: { publish: ['a/#/b'] } }), /invalid topic/);
});

test('rotation: another certificate needs replaceFingerprint256; grace keeps the old one, no grace closes its sessions', () => {
  const dir = brokerDir();
  const live = sessions([{ clientId: 'svc-1', fingerprint256: FP(1) }]);
  const reg = createRegistry({ brokerDir: dir, sessions: live, log: silent });
  reg.registerClient({ clientId: 'svc-1', fingerprint256: FP(1) });
  assert.throws(() => reg.registerClient({ clientId: 'svc-1', fingerprint256: FP(2) }), (e) => e.code === 'fingerprint_conflict');

  const graced = reg.registerClient({ clientId: 'svc-1', fingerprint256: FP(2), replaceFingerprint256: FP(1), graceSeconds: 3600 });
  assert.equal(graced.previousFingerprint256, FP(1));
  assert.equal(graced.disconnected, 0);
  assert.deepEqual(live.closed, []);

  const immediate = reg.registerClient({ clientId: 'svc-1', fingerprint256: FP(3), replaceFingerprint256: FP(2), graceSeconds: 0 });
  assert.equal(immediate.previousFingerprint256, null);
  assert.equal(immediate.disconnected, 1); // the session still on FP(1) is no longer accepted
  assert.deepEqual(live.closed, ['svc-1']);
});

test('grace period ends: the sweep closes sessions still using the old certificate', () => {
  const dir = brokerDir();
  let now = Date.now();
  const live = sessions([{ clientId: 'svc-2', fingerprint256: FP(1) }, { clientId: 'plain', fingerprint256: null }]);
  const reg = createRegistry({ brokerDir: dir, sessions: live, now: () => now, log: silent });
  reg.registerClient({ clientId: 'svc-2', fingerprint256: FP(1) });
  reg.registerClient({ clientId: 'svc-2', fingerprint256: FP(2), replaceFingerprint256: FP(1), graceSeconds: 60 });
  assert.equal(reg.sweepSessions().disconnected, 0);
  now += 61000;
  assert.equal(reg.sweepSessions().disconnected, 1);
  assert.deepEqual(live.closed, ['svc-2']);
});

test('revoke: deny-list first, entries removed, sessions closed, re-registration refused', () => {
  const dir = brokerDir();
  const live = sessions([{ clientId: 'dev5', fingerprint256: FP(5) }, { clientId: 'dev6', fingerprint256: FP(6) }]);
  const reg = createRegistry({ brokerDir: dir, sessions: live, log: silent });
  reg.registerClient({ clientId: 'dev5', fingerprint256: FP(5), acl: { publish: ['pub_c/dev5'] }, messageAuthKey: 'k' });
  reg.registerClient({ clientId: 'dev6', fingerprint256: FP(6) });

  const out = reg.revokeClient('dev5', { reason: 'key_compromise' });
  assert.equal(out.confirmed, true);
  assert.deepEqual(out.revokedFingerprints, [FP(5)]);
  assert.equal(out.disconnected, 1);
  assert.deepEqual(live.closed, ['dev5']);
  assert.equal(read(dir, 'mqtt_revoked.json').certificates[0].reason, 'key_compromise');
  assert.equal(read(dir, 'mqtt_device_certs.json').devices.some((d) => d.clientId === 'dev5'), false);
  assert.equal(read(dir, 'mqtt_acl.json').rules.some((r) => r.clientId === 'dev5'), false);
  assert.equal(read(dir, 'mqtt_message_auth.json').keys.dev5, undefined);
  assert.throws(() => reg.registerClient({ clientId: 'dev5', fingerprint256: FP(5) }), (e) => e.code === 'certificate_revoked');
  // a new certificate for the same clientId is allowed
  assert.equal(reg.registerClient({ clientId: 'dev5', fingerprint256: FP(7) }).confirmed, true);
  // revoking twice is harmless
  assert.equal(reg.revokeClient('dev5', { fingerprint256: FP(5) }).revokedFingerprints.length, 1);
  assert.equal(read(dir, 'mqtt_revoked.json').certificates.length, 1);
  assert.equal(reg.getClient('dev5').exists, true); // FP(7) untouched
});

test('reads never rewrite the broker files (the periodic sweep must not churn them)', () => {
  const dir = brokerDir();
  const live = sessions([{ clientId: 'svc-r', fingerprint256: FP(1) }]);
  const reg = createRegistry({ brokerDir: dir, sessions: live, log: silent });
  reg.registerClient({ clientId: 'svc-r', fingerprint256: FP(1) });
  const before = fs.readdirSync(dir).map((f) => [f, fs.statSync(path.join(dir, f)).mtimeMs]);
  reg.sweepSessions();
  reg.getClient('svc-r');
  reg.listClients();
  assert.deepEqual(fs.readdirSync(dir).map((f) => [f, fs.statSync(path.join(dir, f)).mtimeMs]), before);
});

test('revoke removes the legacy username / password of the client', () => {
  const dir = brokerDir();
  const reg = createRegistry({ brokerDir: dir, log: silent });
  reg.registerClient({ clientId: 'dev7', fingerprint256: FP(7), username: 'user7', password: 'pw7' });
  reg.registerClient({ clientId: 'dev8', fingerprint256: FP(8), username: 'shared', password: 'pw' });
  reg.registerClient({ clientId: 'dev9', fingerprint256: FP(9), username: 'shared', password: 'pw' });
  reg.revokeClient('dev7', { reason: 'x' });
  reg.revokeClient('dev8', { reason: 'x' });
  assert.deepEqual(read(dir, 'mqtt_users.json').users.map((u) => u.username), ['shared']); // still used by dev9
});

test('a revoked certificate presented under another clientId is closed by the sweep', () => {
  const dir = brokerDir();
  const live = sessions([{ clientId: 'thief', fingerprint256: FP(8) }]);
  const reg = createRegistry({ brokerDir: dir, sessions: live, log: silent });
  reg.registerClient({ clientId: 'thief', fingerprint256: FP(8) });
  reg.registerClient({ clientId: 'victim', fingerprint256: FP(9) });
  reg.revokeClient('victim', { fingerprint256: FP(8), reason: 'stolen' });
  assert.deepEqual(live.closed, ['thief']);
  assert.deepEqual(live.reasons, ['certificate_revoked']);
});

test('ACL replace (account rules, ownedSource) and merge (integrations)', () => {
  const dir = brokerDir();
  const reg = createRegistry({ brokerDir: dir, log: silent });
  const SRC = 'web_manager/device_access';
  reg.updateAcl('acc_customer_1', { publish: ['sub_c/dev1'], subscribe: ['pub_c/dev1'], mode: 'replace', source: SRC, ownedSource: true, meta: { account: 'customer_1' } });
  let acl = read(dir, 'mqtt_acl.json');
  assert.equal(acl.rules[2].source, SRC);
  reg.updateAcl('acc_customer_1', { publish: [], subscribe: ['pub_c/dev1'], mode: 'replace', source: SRC, ownedSource: true });
  assert.deepEqual(read(dir, 'mqtt_acl.json').rules[2].publish, []);
  reg.updateAcl('acc_customer_1', { publish: [], subscribe: [], mode: 'replace', source: SRC, ownedSource: true });
  assert.equal(read(dir, 'mqtt_acl.json').rules.length, 2);
  // never overwrite a device / service rule
  assert.throws(() => reg.updateAcl('dev1', { publish: ['x'], mode: 'replace', source: SRC, ownedSource: true }), (e) => e.code === 'foreign_rule');

  // merge extends the effective rule instead of adding a hiding one
  assert.equal(reg.updateAcl('web_manager', { publish: ['homeassistant/#'], subscribe: ['iot/ha/#'], mode: 'merge', source: 'x' }).added, 2);
  assert.equal(reg.updateAcl('web_manager', { publish: ['homeassistant/#'], subscribe: ['iot/ha/#'], mode: 'merge', source: 'x' }).added, 0);
  acl = read(dir, 'mqtt_acl.json');
  assert.deepEqual(acl.rules[1].publish, ['sub_c/+', 'homeassistant/#']);
  assert.equal(acl.rules.length, 2);
});

test('API: scopes per caller; register needs an Idempotency-Key and replays it', async () => {
  const dir = brokerDir();
  const reg = createRegistry({ brokerDir: dir, log: silent });
  const router = createRegistryRouter({ registry: reg, policy: { web_manager: ['broker:register', 'broker:acl', 'broker:revoke', 'broker:read'], ai_server: ['broker:read'] }, log: silent });
  const body = { fingerprint256: FP(1), acl: { publish: ['a/b'] } };
  assert.equal((await router.dispatch({ method: 'PUT', url: '/v1/clients/svc-x', identity: 'web_manager', body })).status, 400);
  assert.equal((await router.dispatch({ method: 'PUT', url: '/v1/clients/svc-x', identity: 'ai_server', headers: { 'idempotency-key': 'reg-0000001' }, body })).status, 403);
  const first = await router.dispatch({ method: 'PUT', url: '/v1/clients/svc-x', identity: 'web_manager', headers: { 'idempotency-key': 'reg-0000001' }, body });
  assert.equal(first.status, 200);
  assert.equal(first.body.confirmed, true);
  const again = await router.dispatch({ method: 'PUT', url: '/v1/clients/svc-x', identity: 'web_manager', headers: { 'idempotency-key': 'reg-0000001' }, body });
  assert.equal(again.body.replayed, true);
  assert.equal((await router.dispatch({ method: 'POST', url: '/v1/clients/svc-x/revoke', identity: 'ai_server', body: {} })).status, 403);
  const listed = await router.dispatch({ method: 'GET', url: '/v1/clients?source=provisioning', identity: 'ai_server' });
  assert.deepEqual(listed.body.clients.map((c) => c.clientId), ['svc-x']);
  const conflict = await router.dispatch({ method: 'PUT', url: '/v1/clients/svc-x', identity: 'web_manager', headers: { 'idempotency-key': 'reg-0000002' }, body: { fingerprint256: FP(2) } });
  assert.equal(conflict.status, 409);
});
