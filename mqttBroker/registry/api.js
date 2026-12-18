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
 *   broker:identity  identity guard (registry/identityGuard.js), cloned-identity handling:
 *                    GET  /v1/identity/overview                 clients, live sessions, open alerts
 *                    GET  /v1/identity/alerts?status=open|acknowledged|resolved|all&clientId=
 *                    POST /v1/identity/alerts/:alertId/ack      {by, note?}
 *                    GET  /v1/clients/:clientId/identity        status, live session, connection history, alerts
 *                    POST /v1/clients/:clientId/quarantine      {by, reason?}  isolate (sessions closed, connects refused)
 *                    POST /v1/clients/:clientId/release         {by, note?}    end a quarantine (false positive)
 *                    POST /v1/clients/:clientId/compromise      {by, reason?}  revoke certificates + HMAC key, block
 *                    POST /v1/clients/:clientId/recovery        {by, method, reference?, note?, ttlHours?}
 *                                                               device verified: allow ONE new identity
 *
 * Register is answered only after the files are written and read back
 * (confirmed: true); the operations are idempotent by clientId + fingerprint,
 * and replays of the same Idempotency-Key return the first answer.
 */
function identityRoutes(identity) {
  if (!identity) return [];
  const by = (body, caller) => (body.by ? caller + ':' + String(body.by).slice(0, 64) : caller);
  return [
    { method: 'GET', path: '/v1/identity/overview', scope: 'broker:identity', handler: () => identity.overview() },
    { method: 'GET', path: '/v1/identity/alerts', scope: 'broker:identity', handler: ({ query }) => ({ alerts: identity.alerts({ status: query.status || 'open', clientId: query.clientId || null }) }) },
    { method: 'POST', path: '/v1/identity/alerts/:alertId/ack', scope: 'broker:identity', handler: ({ params, body, identity: caller }) => identity.acknowledgeAlert(params.alertId, { by: by(body, caller), note: body.note }) },
    { method: 'GET', path: '/v1/clients/:clientId/identity', scope: 'broker:identity', handler: ({ params }) => identity.describe(params.clientId) },
    { method: 'POST', path: '/v1/clients/:clientId/quarantine', scope: 'broker:identity', handler: ({ params, body, identity: caller }) => identity.quarantine(params.clientId, { by: by(body, caller), reason: body.reason }) },
    { method: 'POST', path: '/v1/clients/:clientId/release', scope: 'broker:identity', handler: ({ params, body, identity: caller }) => identity.release(params.clientId, { by: by(body, caller), note: body.note }) },
    { method: 'POST', path: '/v1/clients/:clientId/compromise', scope: 'broker:identity', handler: ({ params, body, identity: caller }) => identity.markCompromised(params.clientId, { by: by(body, caller), reason: body.reason }) },
    {
      method: 'POST', path: '/v1/clients/:clientId/recovery', scope: 'broker:identity',
      handler: ({ params, body, identity: caller }) => identity.approveRecovery(params.clientId, { by: by(body, caller), method: body.method, reference: body.reference, note: body.note, ttlHours: body.ttlHours == null ? null : body.ttlHours }),
    },
  ];
}

function registryRoutes(registry, idempotency, renewal = null, identity = null) {
  const blocked = (clientId) => {
    if (identity && identity.isBlocked(clientId)) throw new mesh.ServiceError(409, 'identity_blocked', clientId + ' is quarantined or compromised.');
  };
  const renewalRoutes = renewal ? [
    { method: 'GET', path: '/v1/renewals', scope: 'broker:renewal', handler: ({ query }) => renewal.overview({ since: query.since }) },
    {
      method: 'POST', path: '/v1/clients/:clientId/renewal-request', scope: 'broker:renewal',
      handler: ({ params, body, identity }) => blocked(params.clientId) || renewal.requestRenewal(params.clientId, { by: body.by ? identity + ':' + body.by : identity, rotateKey: body.rotateKey == null ? null : body.rotateKey }),
    },
    {
      method: 'POST', path: '/v1/clients/:clientId/recovery-ticket', scope: 'broker:renewal',
      handler: ({ params, body, identity }) => blocked(params.clientId) || renewal.issueRecoveryTicket(params.clientId, { by: body.by ? identity + ':' + body.by : identity, ttlHours: body.ttlHours == null ? null : body.ttlHours }),
    },
  ] : [];
  return identityRoutes(identity).concat(renewalRoutes, [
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

function createRegistryRouter({ registry, policy, renewal = null, identity = null, idempotency = mesh.createIdempotencyStore(), log = console }) {
  return mesh.createRouter({ routes: registryRoutes(registry, idempotency, renewal, identity), policy, log });
}

/**
 * Starts the API from the environment when BROKER_REGISTRY_PORT is set:
 *   BROKER_REGISTRY_TLS_CA / _CERT / _KEY   service-identity CA + this API's TLS identity
 *   BROKER_REGISTRY_POLICY                  JSON {"<caller CN>": ["broker:register", ...]}
 */
function startFromEnv({ registry, brokerDir, renewal = null, identity = null, log = console }) {
  const port = Number(process.env.BROKER_REGISTRY_PORT || 0);
  if (!port) return null;
  const policyFile = process.env.BROKER_REGISTRY_POLICY;
  if (!policyFile) throw new Error('BROKER_REGISTRY_POLICY is not configured.');
  const policy = JSON.parse(fs.readFileSync(policyFile, 'utf8'));
  const tls = mesh.loadTls({
    caFile: process.env.BROKER_REGISTRY_TLS_CA, certFile: process.env.BROKER_REGISTRY_TLS_CERT, keyFile: process.env.BROKER_REGISTRY_TLS_KEY,
  }, 'BROKER_REGISTRY_TLS');
  const idempotency = mesh.createIdempotencyStore({ file: path.join(brokerDir, 'registry-data', 'idempotency.json') });
  const router = createRegistryRouter({ registry, policy, renewal, identity, idempotency, log });
  const server = mesh.createServiceServer({ tls, router, log });
  server.listen(port, () => log.log('[registry] Broker Registry API on https://0.0.0.0:' + port));
  return server;
}

module.exports = { registryRoutes, createRegistryRouter, startFromEnv };
