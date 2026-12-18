'use strict';
const { mesh } = require('./shared.js');

/**
 * Typed wrappers of the two remote APIs used by web_manager. The transport is
 * HTTPS with web_manager's own service certificate (mTLS); the PKI and the
 * broker authorise it by its certificate CN and their scope policy.
 */
function createPkiClient(client) {
  return {
    sign: (req, { idempotencyKey }) => client.post('/v1/certificates/sign', req, { idempotencyKey }),
    revoke: (req) => client.post('/v1/certificates/revoke', req),
    caInfo: () => client.get('/v1/ca'),
  };
}

function createBrokerClient(client) {
  const id = (clientId) => '/v1/clients/' + encodeURIComponent(clientId);
  return {
    registerClient: (clientId, body, { idempotencyKey }) => client.put(id(clientId), body, { idempotencyKey }),
    updateAcl: (clientId, body) => client.put(id(clientId) + '/acl', body),
    revokeClient: (clientId, body) => client.post(id(clientId) + '/revoke', body),
    getClient: (clientId) => client.get(id(clientId)),
    listClients: ({ source } = {}) => client.get('/v1/clients' + (source ? '?source=' + encodeURIComponent(source) : '')),
    // Certificate renewal (scope broker:renewal)
    listRenewals: ({ since = 0 } = {}) => client.get('/v1/renewals?since=' + encodeURIComponent(since)),
    requestRenewal: (clientId, body) => client.post(id(clientId) + '/renewal-request', body),
    recoveryTicket: (clientId, body) => client.post(id(clientId) + '/recovery-ticket', body),
    // Cloned-identity handling (scope broker:identity, mqttBroker/registry/identityGuard.js)
    identityOverview: () => client.get('/v1/identity/overview'),
    identityAlerts: ({ status = 'open', clientId = null } = {}) => client.get('/v1/identity/alerts?status=' + encodeURIComponent(status) + (clientId ? '&clientId=' + encodeURIComponent(clientId) : '')),
    acknowledgeAlert: (alertId, body) => client.post('/v1/identity/alerts/' + encodeURIComponent(alertId) + '/ack', body),
    getIdentity: (clientId) => client.get(id(clientId) + '/identity'),
    quarantine: (clientId, body) => client.post(id(clientId) + '/quarantine', body),
    release: (clientId, body) => client.post(id(clientId) + '/release', body),
    markCompromised: (clientId, body) => client.post(id(clientId) + '/compromise', body),
    approveRecovery: (clientId, body) => client.post(id(clientId) + '/recovery', body),
  };
}

/**
 * From the environment (web_manager only receives its own credentials):
 *   PKI_URL, BROKER_REGISTRY_URL           https:// base URLs
 *   SERVICE_TLS_CA                         CA of service identities (verifies the PKI / registry servers)
 *   SERVICE_TLS_CERT / SERVICE_TLS_KEY     web_manager's service identity (CN = web_manager)
 *   SERVICE_HTTP_TIMEOUT_MS, SERVICE_HTTP_RETRIES
 */
function commonOptions(env, log) {
  const tls = mesh.loadTls({ caFile: env.SERVICE_TLS_CA, certFile: env.SERVICE_TLS_CERT, keyFile: env.SERVICE_TLS_KEY }, 'SERVICE_TLS');
  return { tls, timeoutMs: Number(env.SERVICE_HTTP_TIMEOUT_MS || 10000), retries: Number(env.SERVICE_HTTP_RETRIES || 4), log };
}

/** Broker Registry only (ACL sync of user accounts / integrations): needs BROKER_REGISTRY_URL. */
function brokerFromEnv(env = process.env, log = console) {
  if (!env.BROKER_REGISTRY_URL) return null;
  return createBrokerClient(mesh.createServiceClient(Object.assign({ name: 'broker-registry', baseUrl: env.BROKER_REGISTRY_URL }, commonOptions(env, log))));
}

function fromEnv(env = process.env, log = console) {
  if (!env.PKI_URL || !env.BROKER_REGISTRY_URL) return null;
  return {
    pki: createPkiClient(mesh.createServiceClient(Object.assign({ name: 'pki', baseUrl: env.PKI_URL }, commonOptions(env, log)))),
    broker: brokerFromEnv(env, log),
  };
}

module.exports = { createPkiClient, createBrokerClient, fromEnv, brokerFromEnv };
