'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { mesh, credentials } = require('./shared.js');
const { verifyCaChain } = require('./caChain.js');

const { ServiceError, badRequest, notFound, createIdempotencyStore } = mesh;

/**
 * Signs client certificates from CSRs. The PKI never creates or receives a
 * client private key: each backend / device-provisioning host keeps its own.
 *
 * Accepted CSR: valid self-signature, ECDSA P-256 public key, subject exactly
 * CN=<clientId>. Requested extensions are ignored; the certificate always gets
 * the fixed client-auth profile below.
 *
 * Profiles (validity in days: default / maximum):
 *   device  3650 / 3650  ESP firmware, cannot renew itself; EEPROM size limits enforced
 *   service   90 /  397  backend instances (renew with the same key, rotate with a new one)
 *   account  365 /  397  user accounts (browser / app MQTTS access)
 */
const PROFILES = {
  device: { defaultDays: 3650, maxDays: 3650, espLimits: true },
  service: { defaultDays: 90, maxDays: 397, espLimits: false },
  account: { defaultDays: 365, maxDays: 397, espLimits: false },
};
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

function createPki({ caCertFile, caKeyFile, caChainFile = null, dataDir, openssl = defaultOpenssl, now = Date.now, log = console }) {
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

  function validateRequest({ clientId, csr, profile, validityDays }) {
    try { credentials.assertClientId(clientId); } catch (e) { throw badRequest(e.message); }
    if (RESERVED_NAMES.includes(String(clientId).toLowerCase())) throw badRequest('clientId is reserved: ' + clientId);
    const spec = PROFILES[profile];
    if (!spec) throw badRequest('profile must be one of ' + Object.keys(PROFILES).join(', ') + '.');
    const days = validityDays == null ? spec.defaultDays : Number(validityDays);
    if (!Number.isInteger(days) || days < 1 || days > spec.maxDays) throw badRequest('validityDays must be 1-' + spec.maxDays + ' for profile ' + profile + '.');
    if (typeof csr !== 'string' || csr.length > 4096) throw badRequest('csr must be a PEM CERTIFICATE REQUEST (at most 4 KiB).');
    let csrPem;
    try { csrPem = credentials.cleanPem(csr, 'CERTIFICATE REQUEST'); } catch (e) { throw badRequest(e.message); }
    return { spec, days, csrPem };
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

  function issue({ clientId, csr, profile, validityDays, requestedBy, requestId }) {
    const { spec, days, csrPem } = validateRequest({ clientId, csr, profile, validityDays });
    return withTempDir((dir) => {
      const { csrFile, publicKey } = inspectCsr(dir, csrPem, clientId);
      const extFile = path.join(dir, 'client.ext');
      fs.writeFileSync(extFile, EXTENSIONS, { mode: 0o600 });
      // The CA key is read in place (never copied to a temporary file).
      const keyFile = caKeyFile;
      const caFile = caCertFile;
      // Positive 127-bit serial (RFC 5280: at most 20 octets, positive).
      const serialBytes = crypto.randomBytes(16);
      serialBytes[0] &= 0x7f;
      const certificate = credentials.cleanPem(openssl([
        'x509', '-req', '-in', csrFile, '-CA', caFile, '-CAkey', keyFile,
        '-set_serial', '0x' + serialBytes.toString('hex'), '-days', String(days), '-sha256', '-extfile', extFile,
      ]).toString(), 'CERTIFICATE');
      const x509 = new crypto.X509Certificate(certificate);
      if (!x509.verify(caCert.publicKey)) throw new ServiceError(500, 'signing_failed', 'Issued certificate does not verify with the CA.');
      if (credentials.publicKeyFingerprint(x509.publicKey) !== credentials.publicKeyFingerprint(publicKey)) {
        throw new ServiceError(500, 'signing_failed', 'Issued certificate does not carry the CSR key.');
      }
      if (spec.espLimits) {
        const problems = credentials.checkEspLimits({ certificate, caCertificate: caCheck.espTrustAnchor.pem });
        if (problems.length) throw new ServiceError(422, 'esp_limits', problems.join(' '), { retryable: false });
      }
      const record = {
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
      };
      registry.certificates.push(record);
      saveRegistry();
      log.info && log.info('[pki] issued ' + profile + ' certificate ' + record.serial + ' for ' + clientId + ' to ' + requestedBy);
      return Object.assign({}, record, { certificate, caChain: chainPem, trustAnchor: caCheck.espTrustAnchor.pem });
    });
  }

  /** Idempotent by requestId: a retry with the same request returns the same certificate. */
  async function sign(input) {
    if (!input.requestId) throw badRequest('requestId (Idempotency-Key) is required.');
    const request = { clientId: input.clientId, csr: input.csr, profile: input.profile, validityDays: input.validityDays == null ? null : input.validityDays };
    return idempotency.run(input.requestId + '|' + input.requestedBy, request, async () => issue(input));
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
    return { caChain: chainPem, trustAnchor: caCheck.espTrustAnchor.pem, check: Object.assign({}, caCheck, { espTrustAnchor: undefined }) };
  }

  return { sign, revoke, find, revocations, caInfo };
}

module.exports = { createPki, PROFILES, RESERVED_NAMES };
