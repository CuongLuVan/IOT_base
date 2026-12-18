'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createRegistry, createRegistryRouter, createIdentityGuard, createChallengeManager, computeResponse } = require('../registry');

const FP = (n) => Array.from({ length: 32 }, (_, i) => ((n * 7 + i) % 256).toString(16).padStart(2, '0').toUpperCase()).join(':');
const SECRET = 'ab'.repeat(32);

function brokerDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'broker-identity-'));
  const write = (name, value) => fs.writeFileSync(path.join(dir, name), JSON.stringify(value));
  write('mqtt_acl.json', { rules: [] });
  write('mqtt_client_ids.json', { clients: [] });
  write('mqtt_device_certs.json', { devices: [] });
  write('mqtt_users.json', { users: [] });
  write('mqtt_message_auth.json', { keys: {} });
  return dir;
}

/** Captures log lines: secrets must never appear in them. */
function capture() {
  const lines = [];
  const add = (...a) => lines.push(a.join(' '));
  return { lines, info: add, warn: add, error: add, log: add };
}

function sessions() {
  const list = [];
  const closed = [];
  return {
    list: () => list.slice(),
    add: (s) => list.push(s),
    closed,
    disconnect: (clientId, reason) => {
      const i = list.findIndex((s) => s.clientId === clientId);
      if (i === -1) return 0;
      list.splice(i, 1);
      closed.push({ clientId, reason });
      return 1;
    },
  };
}

function setup(config = {}) {
  const dir = brokerDir();
  const clock = { t: Date.parse('2026-12-18T08:00:00Z') };
  const now = () => clock.t;
  const log = capture();
  const live = sessions();
  const guard = createIdentityGuard({ brokerDir: dir, config, now, log, persistDelayMs: 10 });
  const registry = createRegistry({ brokerDir: dir, sessions: live, log, now, identity: guard });
  guard.bindRegistry(registry);
  guard.bindSessions(live);
  // Broker glue as in MqttBroker1885.js
  const broker = {
    connect(clientId, sessionId, { remote, keepalive = 60, fp = FP(1) } = {}) {
      const d = guard.checkConnect({ clientId, remote, fingerprint256: fp });
      if (!d.allow) return d;
      const old = live.list().find((s) => s.clientId === clientId);
      if (old) { live.disconnect(clientId, 'new connection request'); guard.sessionClosed(clientId, old.sessionId); }
      live.add({ clientId, sessionId, fingerprint256: fp });
      guard.sessionOpened({ clientId, sessionId, keepalive, remote, fingerprint256: fp });
      return d;
    },
  };
  return { dir, clock, guard, registry, live, broker, log };
}

test('a new connection never kicks out an active session; a stale one is replaced (reboot / roaming)', () => {
  const { clock, guard, broker, live } = setup();
  assert.equal(broker.connect('dev1', 's1', { remote: '10.0.0.5:1000' }).allow, true);
  clock.t += 10000;
  guard.activity('dev1', 's1');
  const dup = broker.connect('dev1', 's2', { remote: '10.0.0.9:2000' });
  assert.deepEqual(dup, { allow: false, reason: 'duplicate_session' });
  assert.equal(live.list()[0].sessionId, 's1', 'connected session kept');
  // the device rebooted: its old session stops talking; after keepalive x 1.5 the new one wins
  clock.t += 91000;
  const again = broker.connect('dev1', 's3', { remote: '10.0.0.5:1001' });
  assert.deepEqual(again, { allow: true, reason: 'stale_takeover' });
  assert.equal(live.list()[0].sessionId, 's3');
  assert.equal(guard.alerts().length, 0, 'a legitimate reconnect raises no alert');
});

test('legit reconnect storm while the old session times out: rejected, but no clone alert', () => {
  const { clock, guard, broker } = setup();
  broker.connect('dev1', 's1', { remote: '10.0.0.5:1000', keepalive: 60 });
  for (let i = 0; i < 15; i++) { clock.t += 5000; broker.connect('dev1', 'r' + i, { remote: '10.0.0.5:1001' }); }
  assert.equal(guard.alerts().length, 0);
});

test('two live holders of one identity: duplicates rejected, critical alert, no automatic lock-out', () => {
  const { clock, guard, broker, live } = setup();
  broker.connect('dev1', 's1', { remote: '10.0.0.5:1000' });
  for (let i = 0; i < 3; i++) {
    clock.t += 5000;
    guard.activity('dev1', 's1'); // the connected device keeps publishing
    assert.equal(broker.connect('dev1', 'c' + i, { remote: '203.0.113.7:4000' }).allow, false);
  }
  const alerts = guard.alerts();
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].reason, 'concurrent_sessions');
  assert.equal(alerts[0].severity, 'critical');
  assert.ok(alerts[0].evidence.addresses.includes('203.0.113.7:4000'));
  assert.equal(guard.statusOf('dev1').status, 'active', 'autoQuarantine is off by default');
  assert.equal(live.list().length, 1);
  const types = guard.history('dev1').map((e) => e.type);
  assert.ok(types.includes('suspected_clone'));
});

test('autoQuarantine: a critical alert isolates the identity', () => {
  const { clock, guard, broker, live } = setup({ autoQuarantine: true });
  broker.connect('dev1', 's1', { remote: '10.0.0.5:1000' });
  for (let i = 0; i < 3; i++) { clock.t += 5000; guard.activity('dev1', 's1'); broker.connect('dev1', 'c' + i, { remote: '203.0.113.7:4000' }); }
  assert.equal(guard.statusOf('dev1').status, 'quarantined');
  assert.equal(live.list().length, 0);
  assert.equal(broker.connect('dev1', 'x', { remote: '10.0.0.5:1' }).reason, 'identity_quarantined');
});

test('sessions alternating between addresses raise session_flapping', () => {
  const { clock, guard, broker, live } = setup();
  const addrs = ['10.0.0.5', '203.0.113.7', '10.0.0.5', '203.0.113.7'];
  addrs.forEach((a, i) => {
    clock.t += 30000;
    const old = live.list()[0];
    if (old) { live.disconnect('dev1'); guard.sessionClosed('dev1', old.sessionId); }
    broker.connect('dev1', 'f' + i, { remote: a + ':' + (1000 + i) });
  });
  assert.equal(guard.alerts()[0].reason, 'session_flapping');
});

test('quarantine -> release; compromise revokes certificates, blocks connect, renewal and re-registration', () => {
  const { guard, registry, broker, live, dir } = setup();
  registry.registerClient({ clientId: 'dev1', fingerprint256: FP(1), acl: { publish: ['pub_c/dev1'], subscribe: ['sub_c/dev1'] }, messageAuthKey: SECRET });
  broker.connect('dev1', 's1', { remote: '10.0.0.5:1' });
  assert.equal(guard.quarantine('dev1', { by: 'admin_1', reason: 'investigating' }).disconnected, 1);
  assert.equal(broker.connect('dev1', 's2', { remote: '10.0.0.5:2' }).reason, 'identity_quarantined');
  assert.equal(registry.evaluateClient('dev1', { fingerprint256: FP(1) }).ok, false, 'no renewal while quarantined');
  assert.throws(() => registry.registerClient({ clientId: 'dev1', fingerprint256: FP(2) }), (e) => e.code === 'identity_quarantined');
  guard.release('dev1', { by: 'admin_1', note: 'false positive' });
  assert.equal(broker.connect('dev1', 's3', { remote: '10.0.0.5:3' }).allow, true);

  const out = guard.markCompromised('dev1', { by: 'admin_1', reason: 'firmware dump found' });
  assert.deepEqual(out.revokedFingerprints, [FP(1)]);
  assert.equal(out.revokeConfirmed, true);
  assert.ok(out.disconnected >= 1);
  assert.equal(live.list().length, 0);
  const read = (n) => JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8'));
  assert.equal(read('mqtt_message_auth.json').keys.dev1, undefined, 'HMAC key removed');
  assert.ok(read('mqtt_revoked.json').certificates.some((c) => c.fingerprint256 === FP(1)));
  assert.ok(read('mqtt_acl.json').rules.some((r) => r.clientId === 'dev1'), 'topics kept for the reissued identity');
  assert.equal(broker.connect('dev1', 's4', { remote: '10.0.0.5:4' }).reason, 'identity_compromised');
  assert.throws(() => registry.registerClient({ clientId: 'dev1', fingerprint256: FP(2) }), (e) => e.code === 'identity_compromised');
  assert.throws(() => guard.release('dev1', { by: 'admin_1' }), (e) => e.code === 'not_quarantined');
});

test('controlled recovery: verified device gets ONE new identity; old certificate stays refused', () => {
  const { clock, guard, registry, broker } = setup();
  registry.registerClient({ clientId: 'dev1', fingerprint256: FP(1), messageAuthKey: SECRET });
  guard.markCompromised('dev1', { by: 'admin_1' });
  assert.throws(() => guard.approveRecovery('dev1', { by: 'admin_1', method: 'guess' }), /method/);
  const rec = guard.approveRecovery('dev1', { by: 'admin_1', method: 'physical_inspection', reference: 'SN-0042', ttlHours: 1 });
  assert.equal(rec.status, 'recovering');
  assert.throws(() => registry.registerClient({ clientId: 'dev1', fingerprint256: FP(1) }), (e) => e.code === 'certificate_revoked' || e.code === 'certificate_compromised');
  registry.registerClient({ clientId: 'dev1', fingerprint256: FP(2), messageAuthKey: 'cd'.repeat(32) });
  const st = guard.describe('dev1');
  assert.equal(st.status, 'active');
  assert.equal(st.generation, 1);
  assert.equal(broker.connect('dev1', 's1', { remote: '10.0.0.5:1', fp: FP(2) }).allow, true);

  // A recovery window that expires falls back to compromised.
  registry.registerClient({ clientId: 'dev2', fingerprint256: FP(3) });
  guard.markCompromised('dev2', { by: 'admin_1' });
  guard.approveRecovery('dev2', { by: 'admin_1', method: 'owner_confirmation', ttlHours: 1 });
  clock.t += 2 * 3600000;
  assert.equal(guard.statusOf('dev2').status, 'compromised');
  assert.throws(() => registry.registerClient({ clientId: 'dev2', fingerprint256: FP(4) }), (e) => e.code === 'identity_compromised');
});

test('sweep closes sessions of identities blocked by another process', () => {
  const { dir, registry, live, log, clock } = setup();
  registry.registerClient({ clientId: 'dev1', fingerprint256: FP(1) });
  live.add({ clientId: 'dev1', sessionId: 's1', fingerprint256: FP(1) });
  // another process (separate registry host) quarantines dev1
  const other = createIdentityGuard({ brokerDir: dir, config: {}, now: () => clock.t, log, persistDelayMs: 10, dataDir: path.join(dir, 'other') });
  other.quarantine('dev1', { by: 'admin_2' });
  assert.equal(registry.sweepSessions().disconnected, 1);
  assert.equal(live.closed[0].reason, 'identity_blocked');
});

test('challenge-response: fresh, single-use, session-bound; a cloned key still passes; counter regression alerts', () => {
  const { guard, log } = setup({ challenge: { mode: 'enforce', clients: ['dev1'], timeoutSeconds: 20 } });
  const published = [];
  const kicked = [];
  const timers = [];
  const mgr = createChallengeManager({
    guard, keyOf: (id) => (id === 'dev1' ? SECRET : null),
    publish: (topic, payload) => published.push({ topic, payload: JSON.parse(payload) }),
    disconnect: (id, reason) => kicked.push(reason),
    setTimer: (fn) => { timers.push(fn); return { unref() {} }; }, clearTimer: () => {},
  });
  mgr.onConnected('dev1', 'sessA');
  mgr.onSubscribed('dev1', '_identity/dev1/challenge');
  const ch = published[0].payload;
  assert.equal(published[0].topic, '_identity/dev1/challenge');
  assert.match(ch.nonce, /^[0-9a-f]{32}$/);

  const answer = computeResponse(SECRET, 'dev1', ch, 1);
  assert.deepEqual(mgr.handleResponse('dev1', 'sessA', JSON.stringify(answer)), { ok: true, reason: 'verified' });
  // replaying the recorded answer is refused (enforce: session closed)
  assert.equal(mgr.handleResponse('dev1', 'sessA', JSON.stringify(answer)).ok, false);
  assert.deepEqual(kicked, ['identity_challenge_failed']);

  // the clone (same key, its own counter) answers a new challenge correctly ...
  mgr.onConnected('dev1', 'sessB');
  mgr.onSubscribed('dev1', '_identity/dev1/challenge');
  const ch2 = published[1].payload;
  const clone = computeResponse(SECRET, 'dev1', ch2, 1);
  const r = mgr.handleResponse('dev1', 'sessB', JSON.stringify(clone));
  assert.equal(r.ok, true, 'a copied key cannot be told apart cryptographically');
  // ... but its counter does not move forward: alert
  assert.equal(r.reason, 'counter_regression');
  assert.equal(guard.alerts().find((a) => a.reason === 'counter_regression').severity, 'critical');

  // wrong key / answer for another session
  mgr.onConnected('dev1', 'sessC');
  mgr.onSubscribed('dev1', '_identity/dev1/challenge');
  const ch3 = published[2].payload;
  assert.equal(mgr.handleResponse('dev1', 'sessC', JSON.stringify(computeResponse('wrong', 'dev1', ch3, 5))).reason, 'bad_mac');

  // no secret, nonce-answer MAC or key in any log line
  const all = log.lines.join('\n');
  assert.ok(!all.includes(SECRET));
  assert.ok(!all.includes(answer.mac));
});

test('challenge: enforce closes a client that never subscribes; off sends nothing', () => {
  const { guard } = setup({ challenge: { mode: 'enforce', clients: ['*'] } });
  const kicked = [];
  const timers = [];
  const mgr = createChallengeManager({ guard, keyOf: () => SECRET, publish: () => {}, disconnect: (id, r) => kicked.push(r), setTimer: (fn) => { timers.push(fn); return {}; }, clearTimer: () => {} });
  mgr.onConnected('devX', 's1');
  timers[0]();
  assert.deepEqual(kicked, ['identity_challenge_timeout']);

  const off = setup();
  const sent = [];
  const mgr2 = createChallengeManager({ guard: off.guard, keyOf: () => SECRET, publish: (t) => sent.push(t), disconnect: () => {} });
  mgr2.onConnected('dev1', 's1');
  mgr2.onSubscribed('dev1', '_identity/dev1/challenge');
  assert.equal(sent.length, 0);
});

test('Registry API: identity routes need broker:identity; renewal actions refused for blocked identities', async () => {
  const { guard, registry } = setup();
  registry.registerClient({ clientId: 'dev1', fingerprint256: FP(1) });
  const renewal = { requestRenewal: () => ({ ok: true }), issueRecoveryTicket: () => ({ ok: true }), overview: () => ({}) };
  const router = createRegistryRouter({ registry, renewal, identity: guard, policy: { web_manager: ['broker:identity', 'broker:renewal'], monitoring: ['broker:read'] }, log: capture() });
  const call = (identity, method, url, body) => router.dispatch({ identity, method, url, body });
  assert.equal((await call('monitoring', 'POST', '/v1/clients/dev1/quarantine', { by: 'x' })).status, 403);
  const q = await call('web_manager', 'POST', '/v1/clients/dev1/quarantine', { by: 'admin_7', reason: 'clone?' });
  assert.equal(q.body.status, 'quarantined');
  const r = await call('web_manager', 'POST', '/v1/clients/dev1/renewal-request', {});
  assert.equal(r.status, 409);
  assert.equal(r.body.error.code, 'identity_blocked');
  const d = await call('web_manager', 'GET', '/v1/clients/dev1/identity');
  assert.equal(d.body.status, 'quarantined');
  assert.equal(d.body.by, 'web_manager:admin_7');
  const ov = await call('web_manager', 'GET', '/v1/identity/overview');
  assert.ok(ov.body.clients.some((c) => c.clientId === 'dev1' && c.status === 'quarantined'));
});
