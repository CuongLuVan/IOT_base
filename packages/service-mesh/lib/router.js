'use strict';
const { ServiceError } = require('./errors.js');

/**
 * Transport-independent request dispatch with per-service authorisation.
 *
 *   routes: [{ method, path: '/v1/clients/:clientId', scope: 'broker:register', handler }]
 *   policy: { '<service CN>': ['broker:register', ...] }   (no wildcards)
 *
 * The caller's identity is the CN of its verified mTLS client certificate
 * (server.js); a route runs only when the policy grants that identity the
 * route's scope. handler({params, query, body, identity, idempotencyKey})
 * returns the JSON body (status 200) or {status, body}.
 */
const IDEMPOTENCY_KEY = /^[A-Za-z0-9_.:@-]{8,160}$/;

function compile(path) {
  const names = [];
  const pattern = path.replace(/:([A-Za-z]+)/g, (_, name) => { names.push(name); return '([^/]+)'; });
  return { regex: new RegExp('^' + pattern + '$'), names };
}

function normalisePolicy(policy) {
  const out = new Map();
  for (const [identity, scopes] of Object.entries(policy || {})) {
    if (!Array.isArray(scopes)) throw new Error('Policy scopes of ' + identity + ' must be an array.');
    if (scopes.some((s) => typeof s !== 'string' || s.includes('*'))) {
      throw new Error('Policy of ' + identity + ': scopes are exact names, wildcards are not allowed.');
    }
    out.set(identity, new Set(scopes));
  }
  return out;
}

function createRouter({ routes, policy, log = console }) {
  const grants = normalisePolicy(policy);
  const compiled = routes.map((r) => Object.assign({}, r, compile(r.path)));

  async function dispatch({ method, url, identity, headers = {}, body }) {
    try {
      const parsed = new URL(url, 'https://service.local');
      const candidates = compiled.filter((r) => r.regex.test(parsed.pathname));
      if (!candidates.length) throw new ServiceError(404, 'not_found', 'No such endpoint.');
      const route = candidates.find((r) => r.method === method);
      if (!route) throw new ServiceError(405, 'method_not_allowed', 'Method not allowed.');
      if (!identity) throw new ServiceError(401, 'unauthenticated', 'A verified client certificate is required.');
      const scopes = grants.get(identity);
      if (!scopes || !scopes.has(route.scope)) {
        log.warn && log.warn('[service-mesh] ' + identity + ' denied ' + method + ' ' + parsed.pathname + ' (needs ' + route.scope + ')');
        throw new ServiceError(403, 'forbidden', 'Service ' + identity + ' lacks scope ' + route.scope + '.');
      }
      const match = route.regex.exec(parsed.pathname);
      const params = {};
      route.names.forEach((name, i) => { params[name] = decodeURIComponent(match[i + 1]); });
      const idempotencyKey = headers['idempotency-key'] || null;
      if (idempotencyKey !== null && !IDEMPOTENCY_KEY.test(idempotencyKey)) {
        throw new ServiceError(400, 'invalid_idempotency_key', 'Idempotency-Key must be 8-160 safe characters.');
      }
      if (route.idempotent === 'required' && !idempotencyKey) {
        throw new ServiceError(400, 'idempotency_key_required', 'This operation requires an Idempotency-Key header.');
      }
      const result = await route.handler({
        params, query: Object.fromEntries(parsed.searchParams), body: body || {}, identity, idempotencyKey,
      });
      if (result && typeof result === 'object' && Number.isInteger(result.status) && 'body' in result) return result;
      return { status: 200, body: result === undefined ? {} : result };
    } catch (error) {
      if (error instanceof ServiceError) return { status: error.status, body: error.toJSON() };
      log.error && log.error('[service-mesh] ' + method + ' ' + url + ' failed:', error);
      return { status: 500, body: { error: { code: 'internal', message: 'Internal error.' } } };
    }
  }

  return { dispatch, scopesOf: (identity) => Array.from(grants.get(identity) || []) };
}

module.exports = { createRouter, IDEMPOTENCY_KEY };
