'use strict';
const { mesh } = require('./shared.js');

/**
 * PKI HTTP API (mTLS, see server.js). Scopes:
 *   pki:sign    POST /v1/certificates/sign     {clientId, csr, profile, validityDays?}  Idempotency-Key required
 *   pki:revoke  POST /v1/certificates/revoke   {serial | fingerprint256, reason}
 *   pki:read    GET  /v1/certificates/:id      GET /v1/revocations      GET /v1/ca
 */
function pkiRoutes(pki) {
  return [
    {
      method: 'POST', path: '/v1/certificates/sign', scope: 'pki:sign', idempotent: 'required',
      handler: ({ body, identity, idempotencyKey }) => pki.sign({
        clientId: body.clientId, csr: body.csr, profile: body.profile, validityDays: body.validityDays,
        requestedBy: identity, requestId: idempotencyKey,
      }),
    },
    {
      method: 'POST', path: '/v1/certificates/revoke', scope: 'pki:revoke',
      handler: ({ body, identity }) => pki.revoke({ serial: body.serial, fingerprint256: body.fingerprint256, reason: body.reason, requestedBy: identity }),
    },
    {
      method: 'GET', path: '/v1/certificates/:id', scope: 'pki:read',
      handler: ({ params }) => {
        const record = pki.find(params.id);
        if (!record) throw mesh.notFound('Certificate not found.');
        return record;
      },
    },
    { method: 'GET', path: '/v1/revocations', scope: 'pki:read', handler: () => ({ revocations: pki.revocations() }) },
    { method: 'GET', path: '/v1/ca', scope: 'pki:read', handler: () => pki.caInfo() },
  ];
}

function createPkiRouter(pki, policy, log) {
  return mesh.createRouter({ routes: pkiRoutes(pki), policy, log });
}

module.exports = { pkiRoutes, createPkiRouter };
