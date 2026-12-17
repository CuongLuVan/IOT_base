'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

/**
 * MQTTS client certificate of a user account ("acc_<account>", docs/DeviceAccess.md).
 * The files stay in MQTT_CERTS (<clientId>.crt / .key, like device certificates), so
 * the account can fetch them again after a new login on any browser.
 *
 * deps (injected for tests):
 *   certDir, brokerDir                 folders (MQTT_CERTS and its parent)
 *   pki: {getCertificatePaths, issueClientCertificate, cleanPem}
 *   brokerFiles: {updateBrokerFiles, upsertEntry}
 *   syncAccount(account) -> {synced, publish, subscribe}
 *   broker: {host, port}               what a client must connect to
 */
function createAccountCredentials({ certDir, brokerDir, pki, brokerFiles, syncAccount, broker, clientIdOf }) {
  function paths(account) {
    return pki.getCertificatePaths(certDir, clientIdOf(account));
  }

  function exists(account) {
    const p = paths(account);
    return fs.existsSync(p.certificate) && fs.existsSync(p.privateKey);
  }

  function describe(account, { includeKey = false } = {}) {
    const clientId = clientIdOf(account);
    if (!exists(account)) return { issued: false, clientId, broker };
    const p = paths(account);
    const certificate = pki.cleanPem(fs.readFileSync(p.certificate, 'utf8'), 'CERTIFICATE');
    const x509 = new crypto.X509Certificate(certificate);
    const out = {
      issued: true,
      clientId,
      fingerprint256: x509.fingerprint256,
      notAfter: new Date(x509.validTo).toISOString(),
      caCertificate: pki.cleanPem(fs.readFileSync(p.caCertificate, 'utf8'), 'CERTIFICATE'),
      certificate,
      broker,
    };
    if (includeKey) out.privateKey = pki.cleanPem(fs.readFileSync(p.privateKey, 'utf8'), 'PRIVATE KEY');
    return out;
  }

  /**
   * Issues (or with rotate replaces) the certificate, registers it in
   * mqtt_device_certs.json / mqtt_client_ids.json and syncs the account ACL.
   * Without rotate an existing certificate is kept: returns it with created = false.
   */
  async function ensure(account, { rotate = false } = {}) {
    const clientId = clientIdOf(account);
    const p = paths(account);
    const present = [p.certificate, p.privateKey, p.deviceKey].some(fs.existsSync);
    if (present && !rotate && exists(account)) {
      const acl = await syncAccount(account);
      return Object.assign(describe(account, { includeKey: true }), { created: false, acl });
    }
    const backup = {};
    for (const key of ['certificate', 'privateKey', 'deviceKey']) {
      if (fs.existsSync(p[key])) { backup[key] = fs.readFileSync(p[key]); fs.rmSync(p[key]); }
    }
    const created = [];
    try {
      const issued = pki.issueClientCertificate(certDir, clientId, created);
      brokerFiles.updateBrokerFiles(brokerDir, ['deviceCerts', 'clientIds'], (s) => {
        brokerFiles.upsertEntry(s.deviceCerts.devices, 'clientId', clientId, { clientId, fingerprint256: issued.fingerprint256 });
        brokerFiles.upsertEntry(s.clientIds.clients, 'clientId', clientId, { clientId, username: clientId, label: 'Tài khoản ' + account });
      });
      const acl = await syncAccount(account);
      return Object.assign(describe(account, { includeKey: true }), { created: true, acl });
    } catch (error) {
      created.forEach((f) => fs.rmSync(f, { force: true }));
      for (const [key, content] of Object.entries(backup)) fs.writeFileSync(p[key], content, { mode: 0o600 });
      throw error;
    } finally {
      [p.csr, p.ext].forEach((f) => f && fs.rmSync(f, { force: true }));
    }
  }

  return { ensure, describe, exists };
}

// Host / port a user's MQTT client connects to (the broker's public address).
function brokerAddressFromEnv() {
  return {
    host: process.env.MQTT_PUBLIC_HOST || process.env.MQTT_HOST || 'localhost',
    port: Number(process.env.MQTT_PUBLIC_PORT || process.env.MQTT_PORT || 1885),
    protocol: 'mqtts',
  };
}

function fromEnv({ pki, brokerFiles, syncAccount, clientIdOf }) {
  const certDir = process.env.MQTT_CERTS;
  if (!certDir) return null;
  const resolved = path.resolve(certDir);
  return createAccountCredentials({ certDir: resolved, brokerDir: path.dirname(resolved), pki, brokerFiles, syncAccount, clientIdOf, broker: brokerAddressFromEnv() });
}

module.exports = { createAccountCredentials, fromEnv, brokerAddressFromEnv };
