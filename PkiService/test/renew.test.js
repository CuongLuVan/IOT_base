'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const credentials = require('../../packages/mqtt-credentials');
const { createPki } = require('../src/pki.js');
const { buildProfiles } = require('../src/profiles.js');
const { hasOpenssl, makeCa, silent } = require('./helpers.js');

const skip = !hasOpenssl() && 'openssl not installed';
const DAY = 86400000;

function newPki({ ca = makeCa({ days: 3650 }), now = Date.now, profiles, maxRecoveryDays } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pki-renew-'));
  const extra = {};
  if (profiles) extra.profiles = profiles;
  if (maxRecoveryDays != null) extra.maxRecoveryDays = maxRecoveryDays;
  return { ca, pki: createPki(Object.assign({ caCertFile: ca.certFile, caKeyFile: ca.keyFile, dataDir, log: silent, now }, extra)) };
}

async function enrol(pki, clientId, profile = 'device') {
  const key = credentials.generateKeyPair().privateKey;
  const out = await pki.sign({ clientId, csr: credentials.createCsr(clientId, key), profile, validityDays: 30, requestedBy: 'web_manager', requestId: 'enrol-' + clientId });
  return { key, cert: out.certificate, serial: out.serial };
}

const renewReq = (o) => Object.assign({ profile: 'device', requestedBy: 'mqtt_broker' }, o);

test('profiles: overrides validity, rejects invalid values', () => {
  const p = buildProfiles({ device: { defaultDays: 365, maxDays: 825 } });
  assert.equal(p.device.defaultDays, 365);
  assert.equal(p.device.espLimits, true);
  assert.equal(p.service.defaultDays, 90);
  assert.equal(buildProfiles({ device: { maxDays: 400 } }).device.defaultDays, 400);
  assert.throws(() => buildProfiles({ device: { defaultDays: 900, maxDays: 800 } }), /exceeds/);
  assert.throws(() => buildProfiles({ device: { defaultDays: 0 } }), /1-3650/);
  assert.throws(() => buildProfiles({ robot: {} }), /unknown/);
});

test('renew with the same key (no CSR): new serial, same public key, configured validity', { skip }, async () => {
  const { pki } = newPki({ profiles: buildProfiles({ device: { defaultDays: 365, maxDays: 825 } }) });
  const { key, cert, serial } = await enrol(pki, 'dev-a');
  const out = await pki.renew(renewReq({ clientId: 'dev-a', currentCertificate: cert, requestId: 'gw:dev-a:req00001' }));
  assert.notEqual(out.serial, serial);
  assert.equal(out.operation, 'renew');
  assert.equal(out.renewedFrom, serial);
  assert.equal(credentials.certificatePublicKeyFingerprint(out.certificate), credentials.publicKeyFingerprint(crypto.createPublicKey(key)));
  const days = (Date.parse(new crypto.X509Certificate(out.certificate).validTo) - Date.now()) / DAY;
  assert.ok(days > 364 && days < 366, 'validity from the profile: ' + days);
  // retry of a lost answer: same certificate
  const again = await pki.renew(renewReq({ clientId: 'dev-a', currentCertificate: cert, requestId: 'gw:dev-a:req00001' }));
  assert.equal(again.serial, out.serial);
});

test('rotate from a raw public key + proof of possession (ESP format)', { skip }, async () => {
  const { pki } = newPki();
  const { cert } = await enrol(pki, 'dev-b');
  const next = credentials.generateKeyPair().privateKey;
  const proof = credentials.signRenewalPop(next, 'dev-b', 'req-rot-0001');
  const out = await pki.renew(renewReq({ clientId: 'dev-b', currentCertificate: cert, publicKey: proof.publicKey, pop: proof.pop, popRequestId: 'req-rot-0001', requestId: 'gw:dev-b:req-rot-0001' }));
  assert.equal(out.operation, 'rotate');
  assert.equal(credentials.certificatePublicKeyFingerprint(out.certificate), credentials.publicKeyFingerprint(crypto.createPublicKey(next)));
  assert.equal(new crypto.X509Certificate(out.certificate).subject, 'CN=dev-b');
  // a proof for another request id / client does not verify
  const forged = credentials.signRenewalPop(next, 'dev-b', 'req-other-01');
  await assert.rejects(pki.renew(renewReq({ clientId: 'dev-b', currentCertificate: cert, publicKey: forged.publicKey, pop: forged.pop, popRequestId: 'req-rot-0002', requestId: 'gw:dev-b:req-rot-0002' })), (e) => e.status === 400);
});

test('rotate from a CSR (backend services)', { skip }, async () => {
  const { pki } = newPki();
  const { cert } = await enrol(pki, 'svc-1', 'service');
  const next = credentials.generateKeyPair().privateKey;
  const out = await pki.renew(renewReq({ profile: 'service', clientId: 'svc-1', currentCertificate: cert, csr: credentials.createCsr('svc-1', next), requestId: 'gw:svc-1:req-csr-01' }));
  assert.equal(out.operation, 'rotate');
  await assert.rejects(pki.renew(renewReq({ profile: 'service', clientId: 'svc-1', currentCertificate: cert, csr: credentials.createCsr('svc-2', next), requestId: 'gw:svc-1:req-csr-02' })), /CN=svc-1/);
});

test('refuses: revoked, another client, foreign CA, expired without recovery, recovery window closed', { skip }, async () => {
  let clock = Date.now();
  const { pki } = newPki({ now: () => clock, maxRecoveryDays: 60 });
  const a = await enrol(pki, 'dev-c');
  pki.revoke({ serial: a.serial, reason: 'compromised', requestedBy: 'web_manager' });
  await assert.rejects(pki.renew(renewReq({ clientId: 'dev-c', currentCertificate: a.cert, requestId: 'gw:dev-c:r0000001' })), (e) => e.code === 'certificate_revoked');

  const b = await enrol(pki, 'dev-d');
  await assert.rejects(pki.renew(renewReq({ clientId: 'dev-e', currentCertificate: b.cert, requestId: 'gw:dev-e:r0000001' })), (e) => e.code === 'subject_mismatch');

  const other = newPki();
  const foreign = await enrol(other.pki, 'dev-d');
  await assert.rejects(pki.renew(renewReq({ clientId: 'dev-d', currentCertificate: foreign.cert, requestId: 'gw:dev-d:r0000002' })), (e) => e.code === 'not_our_certificate');

  clock += 40 * DAY; // the 30-day certificate expired 10 days ago
  await assert.rejects(pki.renew(renewReq({ clientId: 'dev-d', currentCertificate: b.cert, requestId: 'gw:dev-d:r0000003' })), (e) => e.code === 'certificate_expired');
  const recovered = await pki.renew(renewReq({ clientId: 'dev-d', currentCertificate: b.cert, recovery: true, requestId: 'gw:dev-d:r0000004' }));
  assert.equal(recovered.recovery, true);
  clock += 80 * DAY;
  await assert.rejects(pki.renew(renewReq({ clientId: 'dev-d', currentCertificate: b.cert, recovery: true, requestId: 'gw:dev-d:r0000005' })), (e) => e.code === 'recovery_window_closed');
});

test('legacy certificate (signed by the CA before the PKI kept records) can be renewed', { skip }, async () => {
  const ca = makeCa({ days: 3650 });
  const first = newPki({ ca });
  const legacy = await enrol(first.pki, 'dev-legacy');
  const second = newPki({ ca }); // empty issued.json, same CA
  const out = await second.pki.renew(renewReq({ clientId: 'dev-legacy', currentCertificate: legacy.cert, requestId: 'gw:dev-legacy:r0000001' }));
  assert.equal(out.renewedFrom, new crypto.X509Certificate(legacy.cert).serialNumber);
});
