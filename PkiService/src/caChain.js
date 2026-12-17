'use strict';
const crypto = require('crypto');
const { credentials } = require('./shared.js');

/**
 * CA chain checks, run at start-up and before any change to the CA structure
 * (new root, added intermediate, re-keyed CA): bin/check-ca-chain.js.
 *
 * chainPem: the signing CA first, then its issuers up to the root.
 * The devices keep ONE trust anchor in EEPROM (MTLS_LIMITS.caCertificate, 703 B)
 * and their TLS stacks (mbedTLS / BearSSL) are built for ECDSA P-256, so every
 * certificate of the chain must be P-256 and the root must fit the region.
 */
const YEAR_MS = 365 * 24 * 3600 * 1000;

function describe(cert) {
  return { subject: cert.subject, issuer: cert.issuer, serialNumber: cert.serialNumber, validTo: new Date(cert.validTo).toISOString(), fingerprint256: cert.fingerprint256 };
}

function isP256(key) {
  return key.asymmetricKeyType === 'ec' && (key.asymmetricKeyDetails || {}).namedCurve === 'prime256v1';
}

function verifyCaChain({ chainPem, caKeyPem = null, now = Date.now() }) {
  const errors = [];
  const warnings = [];
  const pems = credentials.splitPemCertificates(chainPem);
  if (!pems.length) return { ok: false, errors: ['No CA certificate found.'], warnings, chain: [] };
  const certs = pems.map((pem) => new crypto.X509Certificate(pem));

  certs.forEach((cert, i) => {
    const label = (i === 0 ? 'signing CA' : 'chain[' + i + ']') + ' (' + cert.subject.replace(/\n/g, ', ') + ')';
    if (!cert.ca) errors.push(label + ' is not a CA certificate (basicConstraints CA:TRUE missing).');
    if (!isP256(cert.publicKey)) errors.push(label + ' does not use an ECDSA P-256 key; ESP devices cannot verify it.');
    const from = Date.parse(cert.validFrom);
    const to = Date.parse(cert.validTo);
    if (now < from) errors.push(label + ' is not valid yet.');
    if (now > to) errors.push(label + ' has expired.');
    else if (to - now < YEAR_MS) warnings.push(label + ' expires on ' + new Date(to).toISOString() + ' (less than one year).');
    const issuer = certs[i + 1] || cert;
    if (!cert.checkIssued(issuer) || !cert.verify(issuer.publicKey)) {
      errors.push(i + 1 < certs.length ? label + ' is not signed by chain[' + (i + 1) + '].' : label + ' is the last certificate but is not self-signed (root missing from the chain).');
    }
  });

  if (caKeyPem) {
    try {
      const key = crypto.createPrivateKey(caKeyPem);
      const probe = crypto.randomBytes(32);
      const signature = crypto.sign('sha256', probe, key);
      if (!crypto.verify('sha256', probe, certs[0].publicKey, signature)) errors.push('The CA private key does not match the signing CA certificate.');
    } catch (e) {
      errors.push('The CA private key cannot be loaded: ' + e.message);
    }
  }

  const root = pems[pems.length - 1];
  const rootSize = Buffer.byteLength(root);
  const espTrustAnchorFits = rootSize <= credentials.MTLS_LIMITS.caCertificate;
  if (!espTrustAnchorFits) {
    errors.push('Root CA certificate is ' + rootSize + ' B; the device CA region holds ' + credentials.MTLS_LIMITS.caCertificate + ' B.');
  }
  if (certs.length > 1) {
    warnings.push('Signing CA is an intermediate: the broker must present/accept the full chain; devices store only the root.');
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    chain: certs.map(describe),
    espTrustAnchor: { pem: root, size: rootSize, maxSize: credentials.MTLS_LIMITS.caCertificate, fits: espTrustAnchorFits },
  };
}

/**
 * Compares a candidate chain with the current one before switching: a different
 * root means every device (one anchor in EEPROM) must be re-provisioned first.
 */
function compareChains(currentPem, candidatePem) {
  const root = (pem) => {
    const all = credentials.splitPemCertificates(pem);
    return all.length ? new crypto.X509Certificate(all[all.length - 1]).fingerprint256 : null;
  };
  const currentRoot = root(currentPem);
  const candidateRoot = root(candidatePem);
  return {
    rootChanged: currentRoot !== candidateRoot,
    currentRoot,
    candidateRoot,
    impact: currentRoot === candidateRoot
      ? 'Same root: devices keep their trust anchor.'
      : 'Root changes: re-provision the CA certificate of every device and service before switching, or they will reject the broker.',
  };
}

module.exports = { verifyCaChain, compareChains };
