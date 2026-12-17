'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { mesh, credentials } = require('./shared.js');
const { verifyCaChain } = require('./caChain.js');
const { BUILT_IN } = require('./profiles.js');

const { ServiceError, badRequest, notFound, createIdempotencyStore } = mesh;

/**
 * Signs client certificates from CSRs. The PKI never creates or receives a
 * client private key: each backend / device-provisioning host keeps its own.
 *
 * Accepted CSR: valid self-signature, ECDSA P-256 public key, subject exactly
 * CN=<clientId>. Requested extensions are ignored; the certificate always gets
 * the fixed client-auth profile below.
 *
 * Profiles (validity in days: default / maximum), configurable (profiles.js):
 *   device  3650 / 3650  ESP firmware; EEPROM size limits enforced
 *   service   90 /  397  backend instances (renew with the same key, rotate with a new one)
 *   account  365 /  397  user accounts (browser / app MQTTS access)
 *
 * renew(): new certificate for a client that already holds one, requested by
 * the broker's renewal gateway on behalf of the client it authenticated by mTLS
 * (scope pki:renew). The PKI checks again that the presented certificate was
 * signed by this CA, names the clientId, is not revoked and not expired
 * (unless the broker vouches for an admin recovery ticket, within
 * maxRecoveryDays). The new key is given as a CSR (backends), as a raw public
 * key + proof of possession (ESP), or omitted (same key: the TLS handshake
 * already proved it).
 */
const PROFILES = BUILT_IN;
const RESERVED_NAMES = ['ca', 'server', 'pki', 'broker'];
const EXTENSIONS = [
  'basicConstraints=critical,CA:FALSE',
  'keyUsage=critical,digitalSignature',
  'extendedKeyUsage=clientAuth',
  'subjectKeyIdentifier=hash',
  'authorityKeyIdentifier=keyid,issuer',
  '',
].join('\n');

function defaultOpenssl(args) {
  return execFileSync('openssl', args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout: 15000, maxBuffer: 1024 * 1024 });
}

function createPki({ caCertFile, caKeyFile, caChainFile = null, dataDir, profiles = PROFILES, maxRecoveryDays = 180, openssl = defaultOpenssl, now = Date.now, log = console }) {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const caCertPem = credentials.cleanPem(fs.readFileSync(caCertFile, 'utf8'), 'CERTIFICATE');
  const chainPem = caChainFile ? fs.readFileSync(caChainFile, 'utf8') : caCertPem;
  const caKeyPem = fs.readFileSync(caKeyFile, 'utf8');
  const caCheck = verifyCaChain({ chainPem, caKeyPem, now: now() });
  if (!caCheck.ok) throw new Error('CA chain check failed: ' + caCheck.errors.join(' '));
  caCheck.warnings.forEach((w) => log.warn && log.warn('[pki] ' + w));
  const caCert = new crypto.X509Certificate(caCertPem);
  if (credentials.splitPemCertificates(chainPem)[0] !== caCertPem) {
    throw new Error('The CA chain must start with the signing CA certificate (' + caCertFile + ').');
  }

  const idempotency = createIdempotencyStore({ file: path.join(dataDir, 'idempotency.json'), now });
  const registryFile = path.join(dataDir, 'issued.json');
  const registry = fs.existsSync(registryFile) ? JSON.parse(fs.readFileSync(registryFile, 'utf8')) : { certificates: [] };

  function saveRegistry() {
    const tmp = registryFile + '.' + process.pid + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(registry, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, registryFile);
  }

  function withTempDir(fn) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pki-'));
    try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }

  function validateProfile({ clientId, profile, validityDays }) {
    try { credentials.assertClientId(clientId); } catch (e) { throw badRequest(e.message); }
    if (RESERVED_NAMES.includes(String(clientId).toLowerCase())) throw badRequest('clientId is reserved: ' + clientId);
    const spec = profiles[profile];
    if (!spec) throw badRequest('profile must be one of ' + Object.keys(profiles).join(', ') + '.');
    const days = validityDays == null ? spec.defaultDays : Number(validityDays);
    if (!Number.isInteger(days) || days < 1 || days > spec.maxDays) throw badRequest('validityDays must be 1-' + spec.maxDays + ' for profile ' + profile + '.');
    return { spec, days };
  }

  function cleanCsr(csr) {
    if (typeof csr !== 'string' || csr.length > 4096) throw badRequest('csr must be a PEM CERTIFICATE REQUEST (at most 4 KiB).');
    try { return credentials.cleanPem(csr, 'CERTIFICATE REQUEST'); } catch (e) { throw badRequest(e.message); }
  }

  function validateRequest({ clientId, csr, profile, validityDays }) {
    const { spec, days } = validateProfile({ clientId, profile, validityDays });
    return { spec, days, csrPem: cleanCsr(csr) };
  }

  function inspectCsr(dir, csrPem, clientId) {
    const csrFile = path.join(dir, 'request.csr');
    fs.writeFileSync(csrFile, csrPem, { mode: 0o600 });
    try {
      openssl(['req', '-in', csrFile, '-verify', '-noout']);
    } catch (_) {
      throw badRequest('CSR signature verification failed.');
    }
    const publicKey = crypto.createPublicKey(openssl(['req', '-in', csrFile, '-noout', '-pubkey']).toString());
    if (publicKey.asymmetricKeyType !== 'ec' || (publicKey.asymmetricKeyDetails || {}).namedCurve !== 'prime256v1') {
      throw badRequest('CSR key must be ECDSA P-256.');
    }
    const subject = openssl(['req', '-in', csrFile, '-noout', '-subject', '-nameopt', 'RFC2253']).toString().trim().replace(/^subject=\s*/, '');
    if (subject !== 'CN=' + clientId) throw badRequest('CSR subject must be exactly CN=' + clientId + ' (got ' + subject + ').');
    return { csrFile, publicKey };
  }

  /**
   * Signs csrFile with the CA. forcePublicKey (KeyObject): the certificate gets
   * this key instead of the CSR's (renewal from a raw public key / same key;
   * the CSR is then only a carrier for the subject, made with a throwaway key).
   */
  function signCertificate(dir, { clientId, csrFile, publicKey, forcePublicKey = null, spec, days, profile, requestedBy, requestId, extra = {} }) {
    const extFile = path.join(dir, 'client.ext');
    fs.writeFileSync(extFile, EXTENSIONS, { mode: 0o600 });
    // The CA key is read in place (never copied to a temporary file).
    const keyFile = caKeyFile;
    const caFile = caCertFile;
    // Positive 127-bit serial (RFC 5280: at most 20 octets, positive).
    const serialBytes = crypto.randomBytes(16);
    serialBytes[0] &= 0x7f;
    const args = [
      'x509', '-req', '-in', csrFile, '-CA', caFile, '-CAkey', keyFile,
      '-set_serial', '0x' + serialBytes.toString('hex'), '-days', String(days), '-sha256', '-extfile', extFile,
    ];
    if (forcePublicKey) {
      const pubFile = path.join(dir, 'forced.pub');
      fs.writeFileSync(pubFile, forcePublicKey.export({ type: 'spki', format: 'pem' }), { mode: 0o600 });
      args.push('-force_pubkey', pubFile);
    }
    const certificate = credentials.cleanPem(openssl(args).toString(), 'CERTIFICATE');
    const x509 = new crypto.X509Certificate(certificate);
    if (!x509.verify(caCert.publicKey)) throw new ServiceError(500, 'signing_failed', 'Issued certificate does not verify with the CA.');
    if (x509.subject !== 'CN=' + clientId) throw new ServiceError(500, 'signing_failed', 'Issued certificate has an unexpected subject.');
    if (credentials.publicKeyFingerprint(x509.publicKey) !== credentials.publicKeyFingerprint(publicKey)) {
      throw new ServiceError(500, 'signing_failed', 'Issued certificate does not carry the requested key.');
    }
    if (spec.espLimits) {
      const problems = credentials.checkEspLimits({ certificate, caCertificate: caCheck.espTrustAnchor.pem });
      if (problems.length) throw new ServiceError(422, 'esp_limits', problems.join(' '), { retryable: false });
    }
    const record = Object.assign({
      serial: x509.serialNumber,
      clientId,
      profile,
      fingerprint256: x509.fingerprint256,
      publicKeySha256: credentials.publicKeyFingerprint(publicKey),
      notBefore: new Date(x509.validFrom).toISOString(),
      notAfter: new Date(x509.validTo).toISOString(),
      issuedAt: new Date(now()).toISOString(),
      requestedBy,
      requestId,
      status: 'issued',
    }, extra);
    registry.certificates.push(record);
    saveRegistry();
    log.info && log.info('[pki] issued ' + profile + ' certificate ' + record.serial + ' for ' + clientId + ' to ' + requestedBy + (extra.renewedFrom ? ' (renewal of ' + extra.renewedFrom + ')' : ''));
    return Object.assign({}, record, { certificate, caChain: chainPem, trustAnchor: caCheck.espTrustAnchor.pem });
  }

  function issue({ clientId, csr, profile, validityDays, requestedBy, requestId }) {
    const { spec, days, csrPem } = validateRequest({ clientId, csr, profile, validityDays });
    return withTempDir((dir) => {
      const { csrFile, publicKey } = inspectCsr(dir, csrPem, clientId);
      return signCertificate(dir, { clientId, csrFile, publicKey, spec, days, profile, requestedBy, requestId });
    });
  }

  /** The certificate a client presented to the broker, checked again here. */
  function checkPresented(clientId, currentCertificate, { recovery }) {
    let pem;
    let x509;
    try {
      pem = credentials.cleanPem(currentCertificate, 'CERTIFICATE');
      x509 = new crypto.X509Certificate(pem);
    } catch (e) {
      throw badRequest('currentCertificate must be a PEM certificate.');
    }
    if (!x509.verify(caCert.publicKey) || !x509.checkIssued(caCert)) throw new ServiceError(403, 'not_our_certificate', 'The presented certificate was not issued by this CA.');
    if (x509.subject !== 'CN=' + clientId) throw new ServiceError(403, 'subject_mismatch', 'The presented certificate does not name ' + clientId + '.');
    const known = find(x509.fingerprint256);
    if (known && known.status === 'revoked') throw new ServiceError(409, 'certificate_revoked', 'The presented certificate was revoked; it cannot be renewed.');
    if (known && known.clientId !== clientId) throw new ServiceError(403, 'subject_mismatch', 'The presented certificate belongs to another client.');
    const notAfter = Date.parse(x509.validTo);
    if (now() > notAfter) {
      const limit = notAfter + maxRecoveryDays * 86400000;
      if (!recovery) throw new ServiceError(403, 'certificate_expired', 'The presented certificate has expired; an admin recovery ticket is required.');
      if (now() > limit) throw new ServiceError(403, 'recovery_window_closed', 'The certificate expired more than ' + maxRecoveryDays + ' days ago; re-provision the client.');
    }
    if (now() < Date.parse(x509.validFrom)) throw new ServiceError(403, 'certificate_not_yet_valid', 'The presented certificate is not valid yet.');
    return { x509, known, legacy: !known };
  }

  function issueRenewal({ clientId, currentCertificate, csr, publicKey, pop, popRequestId, profile, validityDays, recovery = false, requestedBy, requestId }) {
    const { spec, days } = validateProfile({ clientId, profile, validityDays });
    const { x509: current, known } = checkPresented(clientId, currentCertificate, { recovery: Boolean(recovery) });
    return withTempDir((dir) => {
      let csrFile;
      let newKey;
      let forced = null;
      if (csr) {
        ({ csrFile, publicKey: newKey } = inspectCsr(dir, cleanCsr(csr), clientId));
      } else {
        if (publicKey) {
          try { newKey = credentials.verifyRenewalPop({ clientId, requestId: popRequestId, publicKey, pop }); } catch (e) { throw badRequest(e.message); }
        } else {
          newKey = current.publicKey;
        }
        // Subject carrier: CSR from a throwaway key; the certificate gets newKey.
        csrFile = path.join(dir, 'carrier.csr');
        fs.writeFileSync(csrFile, credentials.createCsr(clientId, credentials.generateKeyPair().privateKey), { mode: 0o600 });
        forced = newKey;
      }
      const sameKey = credentials.publicKeyFingerprint(newKey) === credentials.publicKeyFingerprint(current.publicKey);
      const mode = sameKey ? 'renew' : 'rotate';
      return signCertificate(dir, {
        clientId, csrFile, publicKey: newKey, forcePublicKey: forced, spec, days, profile, requestedBy, requestId,
        extra: { renewedFrom: known ? known.serial : current.serialNumber, renewedFromFingerprint256: current.fingerprint256, operation: mode, recovery: Boolean(recovery) },
      });
    });
  }

  /** Idempotent by requestId: a retry with the same request returns the same certificate. */
  async function sign(input) {
    if (!input.requestId) throw badRequest('requestId (Idempotency-Key) is required.');
    const request = { clientId: input.clientId, csr: input.csr, profile: input.profile, validityDays: input.validityDays == null ? null : input.validityDays };
    return idempotency.run(input.requestId + '|' + input.requestedBy, request, async () => issue(input));
  }

  /** Idempotent by requestId like sign(); the gateway derives it from the client's own request id. */
  async function renew(input) {
    if (!input.requestId) throw badRequest('requestId (Idempotency-Key) is required.');
    // The requested KEY identifies a retry (ECDSA signatures of a re-built CSR / proof differ).
    let csrKey = null;
    if (input.csr) { try { csrKey = credentials.csrPublicKeyFingerprint(input.csr); } catch (_) { csrKey = String(input.csr); } }
    const request = {
      clientId: input.clientId, currentCertificate: input.currentCertificate, csrKey, publicKey: input.publicKey || null,
      profile: input.profile, validityDays: input.validityDays == null ? null : input.validityDays, recovery: Boolean(input.recovery),
    };
    return idempotency.run(input.requestId + '|' + input.requestedBy, request, async () => issueRenewal(input));
  }

  function find(serialOrFingerprint) {
    const key = String(serialOrFingerprint || '').toUpperCase();
    return registry.certificates.find((c) => c.serial === key || c.fingerprint256 === key) || null;
  }

  function revoke({ serial, fingerprint256, reason = 'unspecified', requestedBy }) {
    const record = find(serial || fingerprint256);
    if (!record) throw notFound('Certificate not found.');
    if (record.status !== 'revoked') {
      record.status = 'revoked';
      record.revokedAt = new Date(now()).toISOString();
      record.reason = String(reason).slice(0, 64);
      record.revokedBy = requestedBy;
      saveRegistry();
      log.info && log.info('[pki] revoked ' + record.serial + ' (' + record.clientId + ', ' + record.reason + ') by ' + requestedBy);
    }
    return { serial: record.serial, fingerprint256: record.fingerprint256, status: record.status, revokedAt: record.revokedAt, reason: record.reason };
  }

  function revocations() {
    return registry.certificates.filter((c) => c.status === 'revoked' && Date.parse(c.notAfter) > now())
      .map(({ serial, fingerprint256, clientId, revokedAt, reason }) => ({ serial, fingerprint256, clientId, revokedAt, reason }));
  }

  function caInfo() {
    return { caChain: chainPem, trustAnchor: caCheck.espTrustAnchor.pem, check: Object.assign({}, caCheck, { espTrustAnchor: undefined }), profiles };
  }

  return { sign, renew, revoke, find, revocations, caInfo, profiles };
}

module.exports = { createPki, PROFILES, RESERVED_NAMES };
