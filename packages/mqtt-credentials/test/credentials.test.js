'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const c = require('..');

let hasOpenssl = true;
try { execFileSync('openssl', ['version'], { stdio: 'ignore' }); } catch (_) { hasOpenssl = false; }

test('CSR: CN=<clientId>, P-256, self-signature valid; tampering is detected', () => {
  const { privateKey } = c.generateKeyPair();
  const csr = c.createCsr('iot_data_logger-1', privateKey);
  const parsed = c.readCsr(csr);
  assert.equal(parsed.signatureValid, true);
  assert.equal(c.csrPublicKeyFingerprint(csr), c.publicKeyFingerprint(crypto.createPublicKey(privateKey)));

  const der = c.pemToDer(csr, 'CERTIFICATE REQUEST');
  der[der.length - 5] ^= 0xff; // flip a signature byte
  assert.equal(c.readCsr(c.toPem(der, 'CERTIFICATE REQUEST')).signatureValid, false);
});

test('CSR is accepted by openssl and carries only the CN', { skip: !hasOpenssl && 'openssl not installed' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'csr-'));
  const file = path.join(dir, 'r.csr');
  fs.writeFileSync(file, c.createCsr('web_manager-2', c.generateKeyPair().privateKey));
  execFileSync('openssl', ['req', '-in', file, '-verify', '-noout'], { stdio: 'ignore' });
  const subject = execFileSync('openssl', ['req', '-in', file, '-noout', '-subject', '-nameopt', 'RFC2253']).toString().trim();
  assert.equal(subject, 'subject=CN=web_manager-2');
});

test('ESP device key: SEC1 without public key, fits the 255 B EEPROM region, same key', () => {
  const { privateKey } = c.generateKeyPair();
  const espKey = c.toEspDeviceKey(privateKey);
  assert.match(espKey, /^-----BEGIN EC PRIVATE KEY-----\n/);
  assert.ok(Buffer.byteLength(espKey) <= c.MTLS_LIMITS.deviceKey, Buffer.byteLength(espKey) + ' B');
  const reloaded = crypto.createPrivateKey(espKey);
  assert.equal(reloaded.export({ format: 'jwk' }).d, privateKey.export({ format: 'jwk' }).d);
  assert.deepEqual(c.checkEspLimits({ deviceKey: espKey }), []);
  assert.equal(c.checkEspLimits({ certificate: 'x'.repeat(c.MTLS_LIMITS.certificate + 1) }).length, 1);
});

test('only P-256 keys and safe client ids', () => {
  const { privateKey: rsa } = crypto.generateKeyPairSync('rsa', { modulusLength: 1024 });
  assert.throws(() => c.createCsr('x1', rsa), /P-256/);
  const p384 = crypto.generateKeyPairSync('ec', { namedCurve: 'secp384r1' }).privateKey;
  assert.throws(() => c.createCsr('x1', p384), /P-256/);
  assert.throws(() => c.createCsr('bad id/1', c.generateKeyPair().privateKey), /clientId/);
});
