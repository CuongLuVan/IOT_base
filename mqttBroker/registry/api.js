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
 *
 * Register is answered only after the files are written and read back
 * (confirmed: true); the operations are idempotent by clientId + fingerprint,
 * and replays of the same Idempotency-Key return the first answer.
 */
function registryRoutes(registry, idempotency) {
  return [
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
  ];
}

function createRegistryRouter({ registry, policy, idempotency = mesh.createIdempotencyStore(), log = console }) {
  return mesh.createRouter({ routes: registryRoutes(registry, idempotency), policy, log });
}

/**
 * Starts the API from the environment when BROKER_REGISTRY_PORT is set:
 *   BROKER_REGISTRY_TLS_CA / _CERT / _KEY   service-identity CA + this API's TLS identity
 *   BROKER_REGISTRY_POLICY                  JSON {"<caller CN>": ["broker:register", ...]}
 */
function startFromEnv({ registry, brokerDir, log = console }) {
  const port = Number(process.env.BROKER_REGISTRY_PORT || 0);
  if (!port) return null;
  const policyFile = process.env.BROKER_REGISTRY_POLICY;
  if (!policyFile) throw new Error('BROKER_REGISTRY_POLICY is not configured.');
  const policy = JSON.parse(fs.readFileSync(policyFile, 'utf8'));
  const tls = mesh.loadTls({
    caFile: process.env.BROKER_REGISTRY_TLS_CA, certFile: process.env.BROKER_REGISTRY_TLS_CERT, keyFile: process.env.BROKER_REGISTRY_TLS_KEY,
  }, 'BROKER_REGISTRY_TLS');
  const idempotency = mesh.createIdempotencyStore({ file: path.join(brokerDir, 'registry-data', 'idempotency.json') });
  const router = createRegistryRouter({ registry, policy, idempotency, log });
  const server = mesh.createServiceServer({ tls, router, log });
  server.listen(port, () => log.log('[registry] Broker Registry API on https://0.0.0.0:' + port));
  return server;
}

module.exports = { registryRoutes, createRegistryRouter, startFromEnv };
