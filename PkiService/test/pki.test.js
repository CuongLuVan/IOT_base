'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const credentials = require('../../packages/mqtt-credentials');
const { createPki } = require('../src/pki.js');
const { verifyCaChain, compareChains } = require('../src/caChain.js');
const { createPkiRouter } = require('../src/api.js');
const { openssl, hasOpenssl, makeCa, makeIntermediate, silent } = require('./helpers.js');

const skip = !hasOpenssl() && 'openssl not installed';

function newPki(ca = makeCa(), extra = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pki-data-'));
  return { ca, dataDir, pki: createPki(Object.assign({ caCertFile: ca.certFile, caKeyFile: ca.keyFile, dataDir, log: silent }, extra)) };
}

const csrFor = (id, key = credentials.generateKeyPair().privateKey) => ({ key, csr: credentials.createCsr(id, key) });

test('signs a P-256 CSR: CN, key, client-auth profile, CA signature, registry record', { skip }, async () => {
  const { pki, ca } = newPki();
  const { key, csr } = csrFor('iot_data_logger-1');
  const out = await pki.sign({ clientId: 'iot_data_logger-1', csr, profile: 'service', requestedBy: 'web_manager', requestId: 'req-00000001' });
  const cert = new crypto.X509Certificate(out.certificate);
  assert.equal(cert.subject, 'CN=iot_data_logger-1');
  assert.ok(cert.verify(new crypto.X509Certificate(fs.readFileSync(ca.certFile)).publicKey));
  assert.equal(credentials.certificatePublicKeyFingerprint(out.certificate), credentials.publicKeyFingerprint(crypto.createPublicKey(key)));
  assert.equal(cert.ca, false);
  assert.match(cert.keyUsage.join(','), /1\.3\.6\.1\.5\.5\.7\.3\.2/); // clientAuth
  assert.ok((Date.parse(cert.validTo) - Date.now()) / 86400000 <= 91);
  assert.equal(pki.find(out.serial).clientId, 'iot_data_logger-1');
  assert.equal(out.fingerprint256, cert.fingerprint256);
});

test('idempotent by requestId: a lost answer retried returns the same certificate; another CSR is a conflict', { skip }, async () => {
  const { pki } = newPki();
  const { csr } = csrFor('svc-a');
  const req = { clientId: 'svc-a', csr, profile: 'service', requestedBy: 'web_manager', requestId: 'req-same-key' };
  const first = await pki.sign(req);
  const again = await pki.sign(req);
  assert.equal(again.serial, first.serial);
  assert.equal(again.replayed, true);
  await assert.rejects(pki.sign(Object.assign({}, req, { csr: csrFor('svc-a').csr })), (e) => e.status === 409);
  // the same key from another caller is a separate request
  const other = await pki.sign(Object.assign({}, req, { requestedBy: 'other_service' }));
  assert.notEqual(other.serial, first.serial);
});

test('rejects: wrong CN, extra subject fields, RSA key, broken signature, reserved names, bad validity', { skip }, async () => {
  const { pki, ca } = newPki();
  const base = { profile: 'service', requestedBy: 'web_manager' };
  let n = 0;
  const sign = (o) => pki.sign(Object.assign({ requestId: 'req-reject-' + (++n) }, base, o));
  await assert.rejects(sign({ clientId: 'svc-b', csr: csrFor('svc-c').csr }), /CN=svc-b/);

  const rsaKey = path.join(ca.dir, 'rsa.key');
  fs.writeFileSync(rsaKey, openssl(['genpkey', '-algorithm', 'RSA', '-pkeyopt', 'rsa_keygen_bits:2048']));
  const rsaCsr = openssl(['req', '-new', '-key', rsaKey, '-subj', '/CN=svc-b']).toString();
  await assert.rejects(sign({ clientId: 'svc-b', csr: rsaCsr }), /P-256/);

  const ecKey = path.join(ca.dir, 'ec.key');
  fs.writeFileSync(ecKey, openssl(['genpkey', '-algorithm', 'EC', '-pkeyopt', 'ec_paramgen_curve:P-256']));
  const extra = openssl(['req', '-new', '-key', ecKey, '-subj', '/O=evil/CN=svc-b']).toString();
  await assert.rejects(sign({ clientId: 'svc-b', csr: extra }), /exactly CN=svc-b/);

  const der = credentials.pemToDer(csrFor('svc-b').csr, 'CERTIFICATE REQUEST');
  der[der.length - 3] ^= 0x55;
  await assert.rejects(sign({ clientId: 'svc-b', csr: credentials.toPem(der, 'CERTIFICATE REQUEST') }), /signature/);

  await assert.rejects(sign({ clientId: 'ca', csr: csrFor('ca').csr }), /reserved/);
  await assert.rejects(sign({ clientId: 'svc-b', csr: csrFor('svc-b').csr, validityDays: 4000 }), /validityDays/);
  await assert.rejects(sign({ clientId: 'svc-b', csr: csrFor('svc-b').csr, profile: 'root' }), /profile/);
  await assert.rejects(pki.sign({ clientId: 'svc-b', csr: csrFor('svc-b').csr, profile: 'service', requestedBy: 'x' }), /requestId/);
});

test('device profile keeps the certificate within the ESP EEPROM region', { skip }, async () => {
  const { pki } = newPki();
  const { csr } = csrFor('device_1');
  const out = await pki.sign({ clientId: 'device_1', csr, profile: 'device', requestedBy: 'web_manager', requestId: 'req-device-1' });
  assert.ok(Buffer.byteLength(out.certificate) <= credentials.MTLS_LIMITS.certificate);
  assert.ok(Buffer.byteLength(out.trustAnchor) <= credentials.MTLS_LIMITS.caCertificate);
});

test('revocation is recorded and listed', { skip }, async () => {
  const { pki } = newPki();
  const out = await pki.sign({ clientId: 'svc-r', csr: csrFor('svc-r').csr, profile: 'service', requestedBy: 'web_manager', requestId: 'req-revoke-1' });
  const r = pki.revoke({ serial: out.serial, reason: 'key_compromise', requestedBy: 'web_manager' });
  assert.equal(r.status, 'revoked');
  assert.equal(pki.revoke({ fingerprint256: out.fingerprint256, requestedBy: 'web_manager' }).reason, 'key_compromise');
  assert.deepEqual(pki.revocations().map((x) => x.serial), [out.serial]);
  assert.throws(() => pki.revoke({ serial: 'ABCDEF', requestedBy: 'web_manager' }), (e) => e.status === 404);
});

test('CA chain checks: P-256 root ok; RSA / P-384 / key mismatch / broken chain refused; intermediate accepted', { skip }, () => {
  const good = makeCa();
  const report = verifyCaChain({ chainPem: fs.readFileSync(good.certFile, 'utf8'), caKeyPem: fs.readFileSync(good.keyFile, 'utf8') });
  assert.equal(report.ok, true, report.errors.join(' '));
  assert.ok(report.espTrustAnchor.fits);

  const rsa = makeCa({ rsa: true });
  assert.match(verifyCaChain({ chainPem: fs.readFileSync(rsa.certFile, 'utf8') }).errors.join(' '), /P-256/);
  const p384 = makeCa({ curve: 'P-384' });
  assert.equal(verifyCaChain({ chainPem: fs.readFileSync(p384.certFile, 'utf8') }).ok, false);
  const other = makeCa({ cn: 'other' });
  assert.match(verifyCaChain({ chainPem: fs.readFileSync(good.certFile, 'utf8'), caKeyPem: fs.readFileSync(other.keyFile, 'utf8') }).errors.join(' '), /does not match/);

  const inter = makeIntermediate(good);
  const chain = verifyCaChain({ chainPem: fs.readFileSync(inter.chainFile, 'utf8'), caKeyPem: fs.readFileSync(inter.keyFile, 'utf8') });
  assert.equal(chain.ok, true, chain.errors.join(' '));
  assert.equal(chain.chain.length, 2);
  assert.ok(chain.warnings.some((w) => /intermediate/.test(w)));
  // intermediate without its root
  assert.match(verifyCaChain({ chainPem: fs.readFileSync(inter.certFile, 'utf8') }).errors.join(' '), /not self-signed/);
  // intermediate followed by an unrelated root
  const wrong = fs.readFileSync(inter.certFile, 'utf8') + fs.readFileSync(other.certFile, 'utf8');
  assert.match(verifyCaChain({ chainPem: wrong }).errors.join(' '), /not signed by chain\[1\]/);

  // Adding an intermediate keeps the root (devices unaffected); a new root does not.
  assert.equal(compareChains(fs.readFileSync(good.certFile, 'utf8'), fs.readFileSync(inter.chainFile, 'utf8')).rootChanged, false);
  assert.equal(compareChains(fs.readFileSync(good.certFile, 'utf8'), fs.readFileSync(other.certFile, 'utf8')).rootChanged, true);
});

test('PKI refuses to start with a bad CA and signs with an intermediate chain', { skip }, async () => {
  const rsa = makeCa({ rsa: true });
  assert.throws(() => newPki(rsa), /CA chain check failed/);
  const root = makeCa();
  const inter = makeIntermediate(root);
  const { pki } = newPki({ certFile: inter.certFile, keyFile: inter.keyFile, dir: inter.dir }, { caChainFile: inter.chainFile });
  const out = await pki.sign({ clientId: 'svc-i', csr: csrFor('svc-i').csr, profile: 'service', requestedBy: 'web_manager', requestId: 'req-inter-1' });
  assert.equal(credentials.splitPemCertificates(out.caChain).length, 2);
  assert.equal(new crypto.X509Certificate(out.trustAnchor).subject, 'CN=test-ca');
});

test('API: scopes per caller, Idempotency-Key required for sign', { skip }, async () => {
  const { pki } = newPki();
  const router = createPkiRouter(pki, { web_manager: ['pki:sign', 'pki:revoke', 'pki:read'], monitoring: ['pki:read'] }, silent);
  const body = { clientId: 'svc-api', csr: csrFor('svc-api').csr, profile: 'service' };
  assert.equal((await router.dispatch({ method: 'POST', url: '/v1/certificates/sign', identity: 'web_manager', body })).status, 400);
  assert.equal((await router.dispatch({ method: 'POST', url: '/v1/certificates/sign', identity: 'monitoring', headers: { 'idempotency-key': 'k-00000001' }, body })).status, 403);
  const ok = await router.dispatch({ method: 'POST', url: '/v1/certificates/sign', identity: 'web_manager', headers: { 'idempotency-key': 'k-00000001' }, body });
  assert.equal(ok.status, 200);
  assert.equal((await router.dispatch({ method: 'GET', url: '/v1/certificates/' + ok.body.serial, identity: 'monitoring' })).body.clientId, 'svc-api');
  const ca = await router.dispatch({ method: 'GET', url: '/v1/ca', identity: 'monitoring' });
  assert.equal(ca.body.check.ok, true);
});
