'use strict';
const fs = require('fs');
const path = require('path');
const { mesh } = require('./shared.js');

/**
 * Broker Registry API (HTTPS + mTLS, caller = client-certificate CN). Scopes:
 *   broker:register  PUT  /v1/clients/:clientId                Idempotency-Key required
 *   broker:acl       PUT  /v1/clients/:clientId/acl
 *   broker:revoke    POST /v1/clients/:clientId/revoke
 *   broker:read      GET  /v1/clients/:clientId    GET /v1/clients?source=
 *   broker:renewal   GET  /v1/renewals?since=<seq>                 renewal state + journal (web_manager, admin)
 *                    POST /v1/clients/:clientId/renewal-request    {by, rotateKey?}: the client renews at its next check
 *                    POST /v1/clients/:clientId/recovery-ticket    {by, ttlHours?}: allows ONE renewal of the expired
 *                                                                  registered certificate (BROKER_RENEWAL_RECOVERY)
 *
 * Register is answered only after the files are written and read back
 * (confirmed: true); the operations are idempotent by clientId + fingerprint,
 * and replays of the same Idempotency-Key return the first answer.
 */
function registryRoutes(registry, idempotency, renewal = null) {
  const renewalRoutes = renewal ? [
    { method: 'GET', path: '/v1/renewals', scope: 'broker:renewal', handler: ({ query }) => renewal.overview({ since: query.since }) },
    {
      method: 'POST', path: '/v1/clients/:clientId/renewal-request', scope: 'broker:renewal',
      handler: ({ params, body, identity }) => renewal.requestRenewal(params.clientId, { by: body.by ? identity + ':' + body.by : identity, rotateKey: body.rotateKey == null ? null : body.rotateKey }),
    },
    {
      method: 'POST', path: '/v1/clients/:clientId/recovery-ticket', scope: 'broker:renewal',
      handler: ({ params, body, identity }) => renewal.issueRecoveryTicket(params.clientId, { by: body.by ? identity + ':' + body.by : identity, ttlHours: body.ttlHours == null ? null : body.ttlHours }),
    },
  ] : [];
  return renewalRoutes.concat([
    {
      method: 'PUT', path: '/v1/clients/:clientId', scope: 'broker:register', idempotent: 'required',
      handler: ({ params, body, idempotencyKey, identity }) => idempotency.run(identity + '|' + idempotencyKey, { params, body },
        async () => registry.registerClient(Object.assign({}, body, { clientId: params.clientId }))),
    },
    {
      method: 'PUT', path: '/v1/clients/:clientId/acl', scope: 'broker:acl',
      handler: ({ params, body }) => registry.updateAcl(params.clientId, body),
    },
    {
      method: 'POST', path: '/v1/clients/:clientId/revoke', scope: 'broker:revoke',
      handler: ({ params, body }) => registry.revokeClient(params.clientId, body),
    },
    { method: 'GET', path: '/v1/clients/:clientId', scope: 'broker:read', handler: ({ params }) => registry.getClient(params.clientId) },
    { method: 'GET', path: '/v1/clients', scope: 'broker:read', handler: ({ query }) => ({ clients: registry.listClients({ source: query.source || null }) }) },
  ]);
}

function createRegistryRouter({ registry, policy, renewal = null, idempotency = mesh.createIdempotencyStore(), log = console }) {
  return mesh.createRouter({ routes: registryRoutes(registry, idempotency, renewal), policy, log });
}

/**
 * Starts the API from the environment when BROKER_REGISTRY_PORT is set:
 *   BROKER_REGISTRY_TLS_CA / _CERT / _KEY   service-identity CA + this API's TLS identity
 *   BROKER_REGISTRY_POLICY                  JSON {"<caller CN>": ["broker:register", ...]}
 */
function startFromEnv({ registry, brokerDir, renewal = null, log = console }) {
  const port = Number(process.env.BROKER_REGISTRY_PORT || 0);
  if (!port) return null;
  const policyFile = process.env.BROKER_REGISTRY_POLICY;
  if (!policyFile) throw new Error('BROKER_REGISTRY_POLICY is not configured.');
  const policy = JSON.parse(fs.readFileSync(policyFile, 'utf8'));
  const tls = mesh.loadTls({
    caFile: process.env.BROKER_REGISTRY_TLS_CA, certFile: process.env.BROKER_REGISTRY_TLS_CERT, keyFile: process.env.BROKER_REGISTRY_TLS_KEY,
  }, 'BROKER_REGISTRY_TLS');
  const idempotency = mesh.createIdempotencyStore({ file: path.join(brokerDir, 'registry-data', 'idempotency.json') });
  const router = createRegistryRouter({ registry, policy, renewal, idempotency, log });
  const server = mesh.createServiceServer({ tls, router, log });
  server.listen(port, () => log.log('[registry] Broker Registry API on https://0.0.0.0:' + port));
  return server;
}

module.exports = { registryRoutes, createRegistryRouter, startFromEnv };
