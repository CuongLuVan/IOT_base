'use strict';
const provisioning = require('../services/mqttProvisioning/index.js');
const { deviceResponse } = require('./mqttCertificate.controller.js');

/**
 * Cloned MQTT identities (admin "Danh tính thiết bị"). web_manager only
 * orchestrates: detection, connection history and the identity status live on
 * the broker host (mqttBroker/registry/identityGuard.js) and are reached through
 * the Broker Registry API (HTTPS + mTLS, scope broker:identity), so web_manager,
 * the broker and the PKI may run on separate servers.
 *
 *   GET  /api/mqtt-clients/identity/overview         clients, live sessions, open alerts
 *   GET  /api/mqtt-clients/identity/alerts?status=
 *   POST /api/mqtt-clients/identity/alerts/:alertId/ack  {note?}
 *   GET  /api/mqtt-clients/:clientId/identity         status + connection history
 *   POST /api/mqtt-clients/:clientId/quarantine       {reason?}           isolate while investigating
 *   POST /api/mqtt-clients/:clientId/release          {note?}             false positive
 *   POST /api/mqtt-clients/:clientId/compromise       {reason?, confirm}  confirm = clientId
 *        broker: status compromised, certificates deny-listed, HMAC key removed, sessions closed;
 *        then PKI revocation + provisioning record (services/mqttProvisioning)
 *   POST /api/mqtt-clients/:clientId/recovery         {method, reference?, note?, ttl_hours?}
 *        the real device was verified out of band: ONE new identity may be issued
 *   POST /api/mqtt-clients/:clientId/reissue          {mqtt_user?, mqtt_pass?}
 *        ESP device during recovery: new key + certificate + HMAC key (controlled handover)
 *
 * Logs carry the action, clientId and administrator only, never keys or passwords.
 */
const actorOf = (req) => 'admin_' + req.currentUser.users_id;
const CLIENT_ID = /^[A-Za-z0-9_.-]{1,64}$/;
const ALERT_ID = /^al_[0-9a-f]{12}$/;
const ALERT_STATUSES = ['open', 'acknowledged', 'resolved', 'all'];
const METHODS = ['physical_inspection', 'serial_match', 'owner_confirmation', 'factory_reflash', 'other'];

function badRequest(message) {
  return Object.assign(new Error(message), { status: 400, code: 'invalid_input' });
}

function fail(res, error, action) {
  const status = Number.isInteger(error.status) && error.status >= 400 && error.status < 600 ? error.status : (error.status === 0 ? 503 : 500);
  if (status >= 500 && !error.code) console.error('[mqtt-identity] ' + action + ' failed:', error.message);
  else console.warn('[mqtt-identity] ' + action + ' failed: ' + (error.code || '') + ' ' + error.message);
  return res.status(status).json({ error: status >= 500 && !error.code ? 'Unable to ' + action + '.' : error.message, code: error.code || 'internal', retryable: Boolean(error.retryable) });
}

const handle = (action, fn) => async (req, res) => {
  try {
    const out = await fn(req, res);
    if (!res.headersSent) res.status(200).json(out);
  } catch (error) {
    fail(res, error, action);
  }
};

function clientIdOf(req) {
  const id = String(req.params.clientId || '');
  if (!CLIENT_ID.test(id)) throw badRequest('Invalid clientId.');
  return id;
}

function text(value, max) {
  if (value == null || value === '') return null;
  if (typeof value !== 'string' || value.length > max) throw badRequest('Text fields must be strings of at most ' + max + ' characters.');
  return value;
}

function audit(action, clientId, req, extra) {
  console.info('[mqtt-identity] ' + action + ' ' + clientId + ' by ' + actorOf(req) + (extra ? ' (' + extra + ')' : ''));
}

const broker = () => provisioning.broker();

const api = {};

api.overview = handle('read identity overview', async () => broker().identityOverview());

api.alerts = handle('list identity alerts', async (req) => {
  const status = String(req.query.status || 'open');
  if (!ALERT_STATUSES.includes(status)) throw badRequest('status must be one of ' + ALERT_STATUSES.join(', ') + '.');
  const clientId = req.query.clientId ? String(req.query.clientId) : null;
  if (clientId && !CLIENT_ID.test(clientId)) throw badRequest('Invalid clientId.');
  return broker().identityAlerts({ status, clientId });
});

api.acknowledge = handle('acknowledge identity alert', async (req) => {
  const alertId = String(req.params.alertId || '');
  if (!ALERT_ID.test(alertId)) throw badRequest('Invalid alert id.');
  const out = await broker().acknowledgeAlert(alertId, { by: actorOf(req), note: text((req.body || {}).note, 200) });
  audit('alert acknowledged', out.clientId, req, alertId);
  return out;
});

api.describe = handle('read device identity', async (req) => broker().getIdentity(clientIdOf(req)));

api.quarantine = handle('quarantine device identity', async (req) => {
  const clientId = clientIdOf(req);
  const reason = text((req.body || {}).reason, 200);
  const out = await broker().quarantine(clientId, { by: actorOf(req), reason });
  audit('quarantined', clientId, req, (out.disconnected || 0) + ' session(s) closed');
  return out;
});

api.release = handle('release device identity', async (req) => {
  const clientId = clientIdOf(req);
  const out = await broker().release(clientId, { by: actorOf(req), note: text((req.body || {}).note, 200) });
  audit('released', clientId, req);
  return out;
});

/**
 * Confirmed compromise. The broker blocks first (no new connection, no renewal,
 * every session closed, certificates deny-listed, HMAC key removed); then the
 * provisioning record and the PKI revocation follow. A provisioning step that
 * fails is reported (and retried by the reconciler); the broker block stays.
 */
api.compromise = handle('mark device identity compromised', async (req) => {
  const clientId = clientIdOf(req);
  const body = req.body || {};
  if (body.confirm !== clientId) throw badRequest('confirm must repeat the clientId.');
  const reason = text(body.reason, 200) || 'key_compromise';
  const brokerResult = await broker().markCompromised(clientId, { by: actorOf(req), reason });
  audit('marked compromised', clientId, req, (brokerResult.revokedFingerprints || []).length + ' certificate(s) revoked, ' + (brokerResult.disconnected || 0) + ' session(s) closed');
  let provisioningResult = null;
  let provisioningError = null;
  if (provisioning.isConfigured()) {
    try {
      provisioningResult = await provisioning.get().revoke(clientId, { reason: 'key_compromise', actor: actorOf(req) });
    } catch (error) {
      if (error.code !== 'not_active' && error.code !== 'not_found') {
        provisioningError = { code: error.code || 'internal', message: error.message };
        console.warn('[mqtt-identity] provisioning revoke of ' + clientId + ' pending: ' + (error.code || '') + ' ' + error.message);
      }
    }
  }
  return {
    clientId,
    status: brokerResult.status,
    broker: brokerResult,
    provisioning: provisioningResult ? { status: provisioningResult.status, serial: provisioningResult.serial } : null,
    provisioningError,
  };
});

api.recovery = handle('approve device identity recovery', async (req) => {
  const clientId = clientIdOf(req);
  const b = req.body || {};
  if (!METHODS.includes(b.method)) throw badRequest('method must be one of ' + METHODS.join(', ') + '.');
  const ttl = b.ttl_hours == null || b.ttl_hours === '' ? null : Number(b.ttl_hours);
  if (ttl != null && (!Number.isInteger(ttl) || ttl < 1 || ttl > 720)) throw badRequest('ttl_hours must be 1-720.');
  const reference = text(b.reference, 120);
  if (!reference && b.method !== 'other') throw badRequest('reference (serial number, ticket, ...) is required to record how the device was verified.');
  const out = await broker().approveRecovery(clientId, { by: actorOf(req), method: b.method, reference, note: text(b.note, 300), ttlHours: ttl });
  audit('recovery approved', clientId, req, b.method);
  return out;
});

/**
 * New identity for an ESP device whose recovery was approved: same clientId and
 * topics, NEW private key, certificate and HMAC key (the copied ones stay
 * revoked). The key is released once through the usual controlled handover.
 * CSR-capable clients (services) re-register with POST /api/mqtt-clients/register.
 */
api.reissue = handle('reissue device identity', async (req) => {
  const clientId = clientIdOf(req);
  const b = req.body || {};
  const identity = await broker().getIdentity(clientId);
  if (identity.status !== 'recovering') {
    throw Object.assign(new Error(clientId + ' is ' + identity.status + ': approve the recovery of the verified device first.'), { status: 409, code: 'recovery_not_approved' });
  }
  const svc = provisioning.get();
  const previous = await svc.status(clientId).catch((e) => { if (e.code === 'not_found') return null; throw e; });
  const latest = previous && previous.latest;
  if (latest && latest.kind && latest.kind !== 'device') {
    throw Object.assign(new Error('Only ESP devices are reissued here; a ' + latest.kind + ' registers a new CSR (POST /api/mqtt-clients/register).'), { status: 409, code: 'csr_required' });
  }
  const mqttUser = text(b.mqtt_user, 40);
  const mqttPass = text(b.mqtt_pass, 40);
  if ((mqttUser && !mqttPass) || (!mqttUser && mqttPass)) throw badRequest('mqtt_user and mqtt_pass go together.');
  const acl = latest && latest.acl ? latest.acl : { publish: [], subscribe: [] };
  const meta = (latest && latest.metadata) || {};
  const result = await svc.register({
    clientId,
    kind: 'device',
    keyMode: 'server_generated',
    acl,
    label: meta.content || (latest && latest.label) || undefined,
    idempotencyKey: (req.get && req.get('Idempotency-Key')) || b.request_id || null,
    actor: actorOf(req),
    legacy: mqttUser ? { mqttUser, mqttPass } : null,
    messageAuth: true,
    metadata: Object.assign({}, meta, { reissued_after_compromise: true, users_id: req.currentUser.users_id }),
  });
  if (result.status !== 'ACTIVE') {
    throw Object.assign(new Error('Provisioning is ' + result.status + '.'), { status: 409, code: 'not_active' });
  }
  audit('identity reissued', clientId, req, 'generation ' + result.generation);
  return deviceResponse(result);
});

module.exports = { api };
