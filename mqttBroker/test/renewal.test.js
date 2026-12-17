'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const crypto = require('crypto');
const credentials = require('../../packages/mqtt-credentials');
const { createPki } = require('../../PkiService/src/pki.js');
const { hasOpenssl, makeCa, openssl, silent } = require('../../PkiService/test/helpers.js');
const { createRegistry, createRenewalService, createRenewalServer, createRegistryRouter } = require('../registry');

const skip = !hasOpenssl() && 'openssl not installed';
const DAY = 86400000;

function brokerDir(policy) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'broker-renew-'));
  const write = (name, value) => fs.writeFileSync(path.join(dir, name), JSON.stringify(value));
  write('mqtt_acl.json', { rules: [] });
  write('mqtt_client_ids.json', { clients: [] });
  write('mqtt_device_certs.json', { devices: [] });
  write('mqtt_users.json', { users: [] });
  write('mqtt_message_auth.json', { keys: { dev1: 'hmac-secret-unchanged' } });
  if (policy) write('mqtt_renewal_policy.json', policy);
  return dir;
}

function setup({ policy = { defaults: { renewBeforeDays: 10, graceDays: 3 } } } = {}) {
  const ca = makeCa({ days: 3650 });
  const clock = { t: Date.now() + 1000 }; // after the CA's notBefore (whole seconds)
  const now = () => clock.t;
  const pki = createPki({ caCertFile: ca.certFile, caKeyFile: ca.keyFile, dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'pki-')), log: silent, now });
  const dir = brokerDir(policy);
  const registry = createRegistry({ brokerDir: dir, log: silent, now });
  const pkiClient = { renew: (req, { idempotencyKey }) => pki.renew(Object.assign({}, req, { requestedBy: 'mqtt_broker', requestId: idempotencyKey })) };
  const service = createRenewalService({ registry, brokerDir: dir, pki: pkiClient, caCertificates: [fs.readFileSync(ca.certFile, 'utf8')], log: silent, now });
  return { ca, pki, dir, registry, service, clock };
}

async function enrol({ pki, registry, dir }, clientId, { days = 30, legacy = false } = {}) {
  const key = credentials.generateKeyPair().privateKey;
  const out = await pki.sign({ clientId, csr: credentials.createCsr(clientId, key), profile: 'device', validityDays: days, requestedBy: 'web_manager', requestId: 'enrol-' + clientId });
  if (legacy) {
    // entry written before fingerprints were mandatory
    fs.writeFileSync(path.join(dir, 'mqtt_device_certs.json'), JSON.stringify({ devices: [{ clientId, subjectCN: clientId }] }));
  } else {
    registry.registerClient({ clientId, fingerprint256: out.fingerprint256, source: 'provisioning', generation: 1, notAfter: out.notAfter });
  }
  return { key, peer: peerFor(out.certificate) };
}

function peerFor(certificatePem) {
  const x = new crypto.X509Certificate(certificatePem);
  return { clientId: x.subject.replace(/^CN=/, ''), certificatePem, fingerprint256: x.fingerprint256.toUpperCase(), notAfter: new Date(x.validTo).toISOString() };
}

test('status: schedule from the policy, admin request forces renewNow', { skip }, async () => {
  const ctx = setup();
  const { peer } = await enrol(ctx, 'dev1');
  let st = ctx.service.status(peer);
  assert.equal(st.renewNow, false);
  assert.equal(st.renewBeforeDays, 10);
  assert.ok(Math.abs(Date.parse(st.renewAfter) - (Date.parse(peer.notAfter) - 10 * DAY)) < 1000);
  ctx.service.requestRenewal('dev1', { by: 'admin_1', rotateKey: true });
  st = ctx.service.status(peer);
  assert.equal(st.renewNow, true);
  assert.equal(st.rotateKey, true);
  ctx.clock.t += 25 * DAY; // within renewBeforeDays
  assert.equal(ctx.service.status(peer).renewNow, true);
});

test('rotate (ESP format): new cert registered, old one in grace, replay, then retired on switch', { skip }, async () => {
  const ctx = setup();
  const { peer } = await enrol(ctx, 'dev1');
  const next = credentials.generateKeyPair().privateKey;
  const proof = credentials.signRenewalPop(next, 'dev1', 'req-0000001');
  const out = await ctx.service.renew(peer, Object.assign({ requestId: 'req-0000001' }, proof));
  assert.equal(out.operation, 'rotate');
  assert.equal(credentials.certificatePublicKeyFingerprint(out.certificate), credentials.publicKeyFingerprint(crypto.createPublicKey(next)));
  assert.ok(Math.abs(Date.parse(out.graceUntil) - (ctx.clock.t + 3 * DAY)) < 1000);

  let entry = ctx.registry.getClient('dev1');
  assert.equal(entry.fingerprint256, out.fingerprint256);
  assert.equal(entry.previousFingerprint256, peer.fingerprint256);
  assert.equal(entry.generation, 2);
  // HMAC key untouched by a certificate renewal
  assert.equal(JSON.parse(fs.readFileSync(path.join(ctx.dir, 'mqtt_message_auth.json'), 'utf8')).keys.dev1, 'hmac-secret-unchanged');

  // answer lost: the old certificate replays the SAME request -> same certificate
  const again = await ctx.service.renew(peer, Object.assign({ requestId: 'req-0000001' }, proof));
  assert.equal(again.fingerprint256, out.fingerprint256);
  // but cannot start another renewal
  const other = credentials.signRenewalPop(next, 'dev1', 'req-0000002');
  await assert.rejects(ctx.service.renew(peer, Object.assign({ requestId: 'req-0000002' }, other)), (e) => e.code === 'already_renewed');

  // both accepted while in grace
  assert.equal(ctx.registry.evaluateClient('dev1', { fingerprint256: peer.fingerprint256 }).reason, 'previous_in_grace');
  // device connects with the new certificate -> predecessor retired at once
  ctx.service.onAuthenticated({ clientId: 'dev1', fingerprint256: out.fingerprint256, notAfter: out.notAfter, reason: 'current' });
  entry = ctx.registry.getClient('dev1');
  assert.equal(entry.previousFingerprint256, null);
  assert.equal(ctx.registry.evaluateClient('dev1', { fingerprint256: peer.fingerprint256 }).ok, false);
  assert.throws(() => ctx.service.status(peer), (e) => e.status === 403);
  const types = ctx.service.overview().events.map((e) => e.type);
  assert.deepEqual(types.filter((t) => t !== 'requested'), ['issued', 'switched']);
  assert.equal(ctx.service.overview().clients[0].state, 'switched');
});

test('grace period ends without a switch: predecessor dropped by the sweep', { skip }, async () => {
  const ctx = setup();
  const { peer } = await enrol(ctx, 'dev2');
  await ctx.service.renew(peer, { requestId: 'same-key-01' }); // same key
  ctx.clock.t += 4 * DAY;
  ctx.service.sweep();
  assert.equal(ctx.registry.getClient('dev2').previousFingerprint256, null);
  assert.ok(ctx.service.overview().events.some((e) => e.type === 'grace_expired'));
});

test('refuses revoked certificates and policies that require rotation', { skip }, async () => {
  const ctx = setup({ policy: { defaults: { allowSameKey: false } } });
  const { peer } = await enrol(ctx, 'dev3');
  await assert.rejects(ctx.service.renew(peer, { requestId: 'same-key-02' }), (e) => e.code === 'rotation_required');
  ctx.registry.revokeClient('dev3', { reason: 'compromised' });
  await assert.rejects(ctx.service.renew(peer, { requestId: 'same-key-03' }), (e) => e.code === 'certificate_revoked' || e.code === 'unknown_client');
  assert.throws(() => ctx.service.issueRecoveryTicket('dev3', { by: 'admin' }), (e) => e.status === 404 || e.status === 409);
});

test('legacy entry (subjectCN only) is migrated to fingerprints with a grace period', { skip }, async () => {
  const ctx = setup();
  const { peer } = await enrol(ctx, 'dev4', { legacy: true });
  assert.equal(ctx.registry.evaluateClient('dev4', { fingerprint256: peer.fingerprint256, subjectCN: 'dev4' }).reason, 'legacy_subject');
  const out = await ctx.service.renew(peer, { requestId: 'legacy-001' });
  const entry = ctx.registry.getClient('dev4');
  assert.equal(entry.fingerprint256, out.fingerprint256);
  assert.equal(entry.previousFingerprint256, peer.fingerprint256);
});

test('recovery of an expired certificate needs an admin ticket for that exact certificate', { skip }, async () => {
  const ctx = setup();
  const { peer } = await enrol(ctx, 'dev5', { days: 5 });
  ctx.clock.t += 10 * DAY;
  await assert.rejects(ctx.service.recover(peer, { requestId: 'recover-01' }), (e) => e.code === 'no_recovery_ticket');
  const ticket = ctx.service.issueRecoveryTicket('dev5', { by: 'admin_1', ttlHours: 24 });
  assert.equal(ticket.fingerprint256, peer.fingerprint256);
  assert.equal(ctx.service.overview().clients[0].state, 'recovery_pending');
  const next = credentials.generateKeyPair().privateKey;
  const out = await ctx.service.recover(peer, Object.assign({ requestId: 'recover-02' }, credentials.signRenewalPop(next, 'dev5', 'recover-02')));
  assert.equal(out.graceUntil, null); // no grace for an expired certificate
  await assert.rejects(ctx.service.recover(peer, { requestId: 'recover-03' }), (e) => e.code === 'no_recovery_ticket'); // one use
});

test('registry API: renewal routes need broker:renewal', { skip }, async () => {
  const ctx = setup();
  await enrol(ctx, 'dev6');
  const router = createRegistryRouter({ registry: ctx.registry, renewal: ctx.service, policy: { web_manager: ['broker:renewal'], other: ['broker:read'] }, log: silent });
  const ok = await router.dispatch({ method: 'POST', url: '/v1/clients/dev6/renewal-request', identity: 'web_manager', body: { by: 'admin_7', rotateKey: true } });
  assert.equal(ok.status, 200);
  const list = await router.dispatch({ method: 'GET', url: '/v1/renewals?since=0', identity: 'web_manager' });
  assert.equal(list.body.clients[0].state, 'requested');
  assert.equal(list.body.events[0].by, 'web_manager:admin_7');
  const denied = await router.dispatch({ method: 'GET', url: '/v1/renewals', identity: 'other' });
  assert.equal(denied.status, 403);
});

function leaf(ca, cn, { days = 30 } = {}) {
  const key = path.join(ca.dir, cn + '.key');
  fs.writeFileSync(key, openssl(['genpkey', '-algorithm', 'EC', '-pkeyopt', 'ec_paramgen_curve:P-256']));
  const csr = path.join(ca.dir, cn + '.csr');
  openssl(['req', '-new', '-key', key, '-subj', '/CN=' + cn, '-out', csr]);
  const ext = path.join(ca.dir, cn + '.ext');
  fs.writeFileSync(ext, 'subjectAltName=DNS:localhost,IP:127.0.0.1\nextendedKeyUsage=serverAuth,clientAuth\n');
  const crt = path.join(ca.dir, cn + '.crt');
  openssl(['x509', '-req', '-in', csr, '-CA', ca.certFile, '-CAkey', ca.keyFile, '-set_serial', '0x' + crypto.randomBytes(8).toString('hex'),
    '-extfile', ext, '-days', String(days), '-out', crt]);
  return { key: fs.readFileSync(key), cert: fs.readFileSync(crt) };
}

function request(port, { cert, key, ca }, method, urlPath, body) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = https.request({ host: '127.0.0.1', port, method, path: urlPath, cert, key, ca, servername: 'localhost', rejectUnauthorized: true, headers: payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {} }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') }));
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

test('HTTPS gateway: mTLS with the MQTT certificate; no certificate -> 401', { skip }, async () => {
  const ctx = setup();
  const server = leaf(ctx.ca, 'localhost');
  const client = leaf(ctx.ca, 'dev7');
  const fp = new crypto.X509Certificate(client.cert).fingerprint256;
  ctx.registry.registerClient({ clientId: 'dev7', fingerprint256: fp });
  const ca = fs.readFileSync(ctx.ca.certFile);
  const srv = createRenewalServer({ service: ctx.service, tls: { key: server.key, cert: server.cert, ca }, log: silent });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  try {
    const st = await request(port, { cert: client.cert, key: client.key, ca }, 'GET', '/v1/self/renewal');
    assert.equal(st.status, 200);
    assert.equal(st.body.clientId, 'dev7');
    const anon = await request(port, { ca }, 'GET', '/v1/self/renewal');
    assert.equal(anon.status, 401);
    const renewed = await request(port, { cert: client.cert, key: client.key, ca }, 'POST', '/v1/self/renew', { requestId: 'https-0001' });
    assert.equal(renewed.status, 200);
    assert.match(renewed.body.certificate, /BEGIN CERTIFICATE/);
    const recoverWithValid = await request(port, { cert: client.cert, key: client.key, ca }, 'POST', '/v1/self/recover', { requestId: 'https-0002' });
    assert.equal(recoverWithValid.status, 403); // no ticket
  } finally {
    srv.close();
  }
});
