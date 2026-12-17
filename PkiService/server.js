'use strict';
/**
 * MQTT PKI service: the only process with the CA private key.
 *
 * Environment (only what this server needs):
 *   PKI_CA_CERT        signing CA certificate (PEM)
 *   PKI_CA_KEY         signing CA private key (PEM, readable by this service only)
 *   PKI_CA_CHAIN       optional: signing CA + issuers up to the root (PEM bundle)
 *   PKI_DATA_DIR       issued-certificate registry + idempotency store (default ./data)
 *   PKI_PORT           HTTPS port (default 8443)
 *   PKI_TLS_CA         service-identity CA: verifies callers' client certificates
 *   PKI_TLS_CERT / PKI_TLS_KEY   this server's TLS identity
 *   PKI_POLICY         JSON file {"<caller CN>": ["pki:sign", "pki:renew", "pki:revoke", "pki:read"]}
 *   PKI_PROFILES       optional: validity per profile, JSON file or inline JSON (src/profiles.js)
 *   PKI_MAX_RECOVERY_DAYS  optional: renewal of an expired certificate through a recovery ticket (default 180)
 */
const fs = require('fs');
const path = require('path');
const { mesh } = require('./src/shared.js');
const { createPki } = require('./src/pki.js');
const { createPkiRouter } = require('./src/api.js');
const { profilesFromEnv, maxRecoveryDaysFromEnv } = require('./src/profiles.js');

function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(name + ' is not configured.');
  return value;
}

function main() {
  const pki = createPki({
    caCertFile: required('PKI_CA_CERT'),
    caKeyFile: required('PKI_CA_KEY'),
    caChainFile: process.env.PKI_CA_CHAIN || null,
    dataDir: path.resolve(process.env.PKI_DATA_DIR || path.join(__dirname, 'data')),
    profiles: profilesFromEnv(process.env),
    maxRecoveryDays: maxRecoveryDaysFromEnv(process.env),
  });
  const policy = JSON.parse(fs.readFileSync(required('PKI_POLICY'), 'utf8'));
  const router = createPkiRouter(pki, policy, console);
  const tls = mesh.loadTls({ caFile: process.env.PKI_TLS_CA, certFile: process.env.PKI_TLS_CERT, keyFile: process.env.PKI_TLS_KEY }, 'PKI_TLS');
  const port = Number(process.env.PKI_PORT || 8443);
  mesh.createServiceServer({ tls, router }).listen(port, () => console.log('[pki] listening on https://0.0.0.0:' + port));
}

if (require.main === module) main();
module.exports = { main };
