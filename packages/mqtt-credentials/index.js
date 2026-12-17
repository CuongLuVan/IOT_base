'use strict';
/**
 * MQTT client credentials without the openssl CLI (Node crypto + a minimal DER
 * encoder), shared by web_manager, the enrolment CLI and the PKI service.
 *
 *  - generateKeyPair()             ECDSA P-256 key pair (KeyObjects)
 *  - createCsr(clientId, key)      PKCS#10 CSR, subject CN=<clientId>, signed ecdsa-with-SHA256
 *  - toEspDeviceKey(key)           SEC1 "EC PRIVATE KEY" without the public key: the
 *                                  smallest form, for the device EEPROM (MTLS_LIMITS.deviceKey)
 *  - checkEspLimits({...})         sizes against the DeviceIOT EEPROM regions
 *  - csrPublicKeyFingerprint(csr)  SHA-256 of the CSR's SubjectPublicKeyInfo (renew = same key)
 *
 * The private key never leaves the process that called generateKeyPair(): the
 * PKI only receives the CSR.
 */
const crypto = require('crypto');

// Device EEPROM regions (DeviceIOT/define_All.h: MTLS_*_MAX_LENGTH, without the '\0').
const MTLS_LIMITS = Object.freeze({ caCertificate: 703, certificate: 767, deviceKey: 255 });
const CLIENT_ID_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/;

// ---- minimal DER encoder / reader ------------------------------------------
function derLength(n) {
  if (n < 0x80) return Buffer.from([n]);
  const bytes = [];
  while (n > 0) { bytes.unshift(n & 0xff); n >>= 8; }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
function tlv(tag, content) { return Buffer.concat([Buffer.from([tag]), derLength(content.length), content]); }
const seq = (...items) => tlv(0x30, Buffer.concat(items));
const set = (...items) => tlv(0x31, Buffer.concat(items));
function oid(dotted) {
  const parts = dotted.split('.').map(Number);
  const out = [parts[0] * 40 + parts[1]];
  for (const value of parts.slice(2)) {
    const chunk = [value & 0x7f];
    let v = value >> 7;
    while (v > 0) { chunk.unshift(0x80 | (v & 0x7f)); v >>= 7; }
    out.push(...chunk);
  }
  return tlv(0x06, Buffer.from(out));
}

/** Reads one TLV at offset: {tag, header, length, start, end}. */
function readTlv(buf, offset) {
  const tag = buf[offset];
  let len = buf[offset + 1];
  let header = 2;
  if (len & 0x80) {
    const count = len & 0x7f;
    if (count < 1 || count > 3) throw new Error('Unsupported DER length.');
    len = 0;
    for (let i = 0; i < count; i++) len = (len << 8) | buf[offset + 2 + i];
    header += count;
  }
  const start = offset + header;
  const end = start + len;
  if (end > buf.length) throw new Error('Truncated DER.');
  return { tag, header, length: len, start, end };
}

const OID_COMMON_NAME = '2.5.4.3';
const OID_ECDSA_SHA256 = '1.2.840.10045.4.3.2';
const OID_PRIME256V1 = '1.2.840.10045.3.1.7';

// ---- PEM helpers -------------------------------------------------------------
/** Keeps only the requested PEM block (no "Bag Attributes", EC PARAMETERS, CRLF...). */
function cleanPem(text, label) {
  const pattern = new RegExp('-----BEGIN ' + label + '-----[\\s\\S]+?-----END ' + label + '-----');
  const block = String(text || '').match(pattern);
  if (!block) throw new Error('No ' + label + ' PEM block found.');
  return block[0].split(/\r?\n/).map((line) => line.trim()).filter(Boolean).join('\n') + '\n';
}

/** All CERTIFICATE blocks of a PEM bundle, in order. */
function splitPemCertificates(text) {
  return (String(text || '').match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) || [])
    .map((block) => cleanPem(block, 'CERTIFICATE'));
}

function toPem(der, label) {
  const body = der.toString('base64').match(/.{1,64}/g).join('\n');
  return '-----BEGIN ' + label + '-----\n' + body + '\n-----END ' + label + '-----\n';
}

function pemToDer(pem, label) {
  const clean = cleanPem(pem, label);
  return Buffer.from(clean.replace(/-----[^-]+-----/g, '').replace(/\s+/g, ''), 'base64');
}

// ---- keys --------------------------------------------------------------------
function assertP256(key) {
  const details = key.asymmetricKeyDetails || {};
  if (key.asymmetricKeyType !== 'ec' || details.namedCurve !== 'prime256v1') {
    throw new Error('Only ECDSA P-256 keys are supported.');
  }
}

function generateKeyPair() {
  return crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
}

function toPrivateKeyObject(key) {
  const object = key instanceof crypto.KeyObject ? key : crypto.createPrivateKey(key);
  if (object.type !== 'private') throw new Error('A private key is required.');
  assertP256(object);
  return object;
}

/** PKCS#8 "PRIVATE KEY" PEM (what Node / mqtt.js / paho load). */
function privateKeyPem(key) {
  return toPrivateKeyObject(key).export({ type: 'pkcs8', format: 'pem' }).toString();
}

/**
 * SEC1 ECPrivateKey without the optional public key:
 *   SEQUENCE { INTEGER 1, OCTET STRING d, [0] OID prime256v1 }
 * Same bytes as `openssl ec -no_public` (about 227 B of PEM, region holds 255 B).
 */
function toEspDeviceKey(key) {
  const jwk = toPrivateKeyObject(key).export({ format: 'jwk' });
  const d = Buffer.from(jwk.d, 'base64url');
  const scalar = Buffer.concat([Buffer.alloc(32 - d.length), d]);
  const der = seq(tlv(0x02, Buffer.from([1])), tlv(0x04, scalar), tlv(0xa0, oid(OID_PRIME256V1)));
  return toPem(der, 'EC PRIVATE KEY');
}

// ---- CSR -----------------------------------------------------------------------
function assertClientId(clientId) {
  if (typeof clientId !== 'string' || !CLIENT_ID_PATTERN.test(clientId)) {
    throw new Error('clientId must be 1-64 letters, digits, dots, underscores or hyphens.');
  }
}

/** PKCS#10 CertificationRequest with subject CN=<clientId> and no attributes. */
function createCsr(clientId, key) {
  assertClientId(clientId);
  const privateKey = toPrivateKeyObject(key);
  const publicKey = crypto.createPublicKey(privateKey);
  const subject = seq(set(seq(oid(OID_COMMON_NAME), tlv(0x0c, Buffer.from(clientId, 'utf8')))));
  const info = seq(
    tlv(0x02, Buffer.from([0])),
    subject,
    publicKey.export({ type: 'spki', format: 'der' }),
    Buffer.from([0xa0, 0x00]),
  );
  const signature = crypto.sign('sha256', info, { key: privateKey, dsaEncoding: 'der' });
  const der = seq(info, seq(oid(OID_ECDSA_SHA256)), tlv(0x03, Buffer.concat([Buffer.from([0]), signature])));
  return toPem(der, 'CERTIFICATE REQUEST');
}

/**
 * Reads the CSR's SubjectPublicKeyInfo (DER) and verifies its self-signature.
 * Used to compare the key of a renewal CSR with the active certificate; the
 * PKI still verifies the CSR itself with openssl.
 */
function readCsr(csrPem) {
  const der = pemToDer(csrPem, 'CERTIFICATE REQUEST');
  const outer = readTlv(der, 0);
  const info = readTlv(der, outer.start);
  const infoDer = der.subarray(info.start - info.header, info.end);
  const version = readTlv(der, info.start);
  const subject = readTlv(der, version.end);
  const spki = readTlv(der, subject.end);
  const spkiDer = der.subarray(subject.end, spki.end);
  const algorithm = readTlv(der, info.end);
  const bitString = readTlv(der, algorithm.end);
  const signature = der.subarray(bitString.start + 1, bitString.end);
  const publicKey = crypto.createPublicKey({ key: spkiDer, format: 'der', type: 'spki' });
  assertP256(publicKey);
  const valid = crypto.verify('sha256', infoDer, { key: publicKey, dsaEncoding: 'der' }, signature);
  return { publicKey, spkiDer, signatureValid: valid };
}

function publicKeyFingerprint(publicKey) {
  const object = publicKey instanceof crypto.KeyObject ? publicKey : crypto.createPublicKey(publicKey);
  return crypto.createHash('sha256').update(object.export({ type: 'spki', format: 'der' })).digest('hex');
}

function csrPublicKeyFingerprint(csrPem) {
  return publicKeyFingerprint(readCsr(csrPem).publicKey);
}

function certificatePublicKeyFingerprint(certificatePem) {
  return publicKeyFingerprint(new crypto.X509Certificate(certificatePem).publicKey);
}

/** Sizes against the device EEPROM; returns the list of violations (empty = fits). */
function checkEspLimits(material) {
  const problems = [];
  for (const [key, limit] of Object.entries(MTLS_LIMITS)) {
    if (material[key] == null) continue;
    const size = Buffer.byteLength(material[key]);
    if (size > limit) problems.push(key + ' is ' + size + ' B; the device region holds ' + limit + ' B.');
  }
  return problems;
}

module.exports = {
  MTLS_LIMITS, CLIENT_ID_PATTERN,
  cleanPem, splitPemCertificates, toPem, pemToDer,
  generateKeyPair, privateKeyPem, toEspDeviceKey, createCsr, readCsr, assertClientId,
  publicKeyFingerprint, csrPublicKeyFingerprint, certificatePublicKeyFingerprint, checkEspLimits,
};
