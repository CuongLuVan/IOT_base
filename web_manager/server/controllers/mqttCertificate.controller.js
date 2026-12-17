'use strict';
const provisioning = require('../services/mqttProvisioning/index.js');
const { credentials } = require('../services/mqttProvisioning/shared.js');

/**
 * Orchestration endpoints for MQTT client certificates (web_manager).
 *
 * web_manager validates the request and the caller's business permission, then
 * hands the work to services/mqttProvisioning, which calls the PKI service
 * (signs CSRs; the only holder of ca.key) and the Broker Registry (registers the
 * certificate / ACL on the broker host) over HTTPS + mTLS. Success is reported
 * only for status ACTIVE: certificate issued AND registration confirmed by the
 * broker.
 *
 *   POST /api/document/saveCertificateMqtt   (kept) ESP device, server-generated key + handover
 *   POST /api/document/getCertificateMqtt    (kept) certificate + CA of a device, never its key
 *   /api/mqtt-clients/...                    register (CSR), ACL, renew, rotate, revoke, handover, reconcile
 */
const RESERVED = ['ca', 'server', 'pki', 'broker'];
const DEVICE_ID = /^[A-Za-z0-9_.-]{1,40}$/;

const actorOf = (req) => 'admin_' + req.currentUser.users_id;
const idempotencyKeyOf = (req) => (req.get && req.get('Idempotency-Key')) || (req.body && req.body.request_id) || null;

function fail(res, error, action) {
  const status = Number.isInteger(error.status) && error.status >= 400 && error.status < 600 ? error.status : 500;
  if (status >= 500 && !error.code) console.error('[mqtt-certificates] ' + action + ' failed:', error);
  else console.warn('[mqtt-certificates] ' + action + ' failed: ' + (error.code || '') + ' ' + error.message);
  const body = {
    error: status >= 500 && !error.code ? 'Unable to ' + action + '.' : error.message,
    code: error.code || 'internal',
    retryable: Boolean(error.retryable),
  };
  // Where the operation stopped (PENDING / ISSUED / FAILED) so the client can retry with the same key.
  if (error.provisioning) body.provisioning = { provisioning_id: error.provisioning.provisioning_id, status: error.provisioning.status, failed_stage: error.provisioning.failed_stage };
  else if (error.details && error.details.status) body.provisioning = { provisioning_id: error.details.provisioning_id, status: error.details.status };
  return res.status(status).json(body);
}

const handle = (action, fn) => async (req, res) => {
  try {
    const out = await fn(req, res);
    if (!res.headersSent) res.status(200).json(out);
  } catch (error) {
    fail(res, error, action);
  }
};

function badRequest(message) {
  return Object.assign(new Error(message), { status: 400, code: 'invalid_input' });
}

function getMqttIdentity(body) {
  const fallbackId = body.type == null ? '' : String(Number(body.type) + 10);
  const mqttId = String(body.mqtt_id || fallbackId).trim();
  if (!DEVICE_ID.test(mqttId)) throw badRequest('mqtt_id must contain only letters, numbers, dots, underscores, or hyphens.');
  if (RESERVED.includes(mqttId.toLowerCase())) throw badRequest('mqtt_id is reserved: ' + mqttId);
  return mqttId;
}

function fileInfo(name, content, maxSize) {
  return content ? { name, size: Buffer.byteLength(content), maxSize: maxSize || null, content } : null;
}

// Same fields as before the refactor (admin DeviceCertificateSetup.js, certificate-save.ejs).
function deviceResponse(result) {
  const s = result.secrets || {};
  const id = result.client_id;
  const files = {
    caCertificate: fileInfo('ca.crt', result.ca_certificate, credentials.MTLS_LIMITS.caCertificate),
    certificate: fileInfo(id + '.crt', result.certificate, credentials.MTLS_LIMITS.certificate),
    privateKey: fileInfo(id + '.key', s.privateKey, null),
    deviceKey: fileInfo(id + '.esp.key', s.deviceKey, credentials.MTLS_LIMITS.deviceKey),
  };
  return {
    status: result.status,
    provisioning_id: result.provisioning_id,
    mqtt_microservice_id: result.mqtt_microservice_id,
    mqtt_id: id,
    fingerprint256: result.fingerprint256,
    not_after: result.not_after,
    mqtt_message_key: s.messageAuthKey || null,
    // The broker re-reads its configuration on every connection.
    requiresBrokerRestart: false,
    files,
    caCertificate: result.ca_certificate,
    certificate: result.certificate,
    privateKey: s.privateKey || null,
    deviceKey: s.deviceKey || null,
    client_dir: result.certificate,
    handover: result.handover,
    key_delivered: Boolean(s.privateKey),
  };
}

/**
 * ESP device without CSR support: web_manager generates the key in memory,
 * the PKI signs its CSR, the broker registers it; the key is returned only
 * once the registration is ACTIVE (controlled handover: TTL, claim limit,
 * confirm wipes it). Repeating the request (same Idempotency-Key / request_id,
 * or the same mqtt_id by the same user) resumes instead of creating a duplicate.
 */
const saveCertificateMqtt = handle('save MQTT certificate/configuration', async (req) => {
  const body = req.body || {};
  const mqttId = getMqttIdentity(body);
  const config = {};
  for (const field of ['content', 'mqtt_pub', 'mqtt_sub', 'mqtt_user', 'mqtt_pass']) {
    config[field] = body[field] == null ? '' : String(body[field]).trim();
    if (config[field].length > 40) throw badRequest(field + ' must be 40 characters or fewer.');
  }
  if (!config.mqtt_user || !config.mqtt_pass) throw badRequest('mqtt_user and mqtt_pass are required.');
  const acl = { publish: config.mqtt_pub ? [config.mqtt_pub] : [], subscribe: config.mqtt_sub ? [config.mqtt_sub] : [] };
  const result = await provisioning.get().register({
    clientId: mqttId,
    kind: 'device',
    keyMode: 'server_generated',
    acl,
    label: config.content,
    idempotencyKey: idempotencyKeyOf(req),
    actor: actorOf(req),
    legacy: { mqttUser: config.mqtt_user, mqttPass: config.mqtt_pass },
    messageAuth: true,
    metadata: { content: config.content, mqtt_pub: config.mqtt_pub, mqtt_sub: config.mqtt_sub, mqtt_user: config.mqtt_user, users_id: req.currentUser.users_id },
  });
  if (result.status !== 'ACTIVE') {
    throw Object.assign(new Error('Provisioning is ' + result.status + '.'), { status: 409, code: 'not_active', details: result });
  }
  return deviceResponse(result);
});

// Certificate + CA of a device (public material). Private keys are never read back.
const getCertificateMqtt = handle('read MQTT certificate', async (req) => {
  const mqttId = getMqttIdentity(req.body || {});
  const state = await provisioning.get().status(mqttId);
  if (!state.active) throw Object.assign(new Error(mqttId + ' has no active certificate.'), { status: 404, code: 'not_active' });
  return Object.assign(deviceResponse(state.active), { privateKey: null, deviceKey: null });
});

// ---- /api/mqtt-clients ------------------------------------------------------
function requireKey(req) {
  const key = idempotencyKeyOf(req);
  if (!key) throw badRequest('Idempotency-Key header (or request_id) is required.');
  return key;
}

const api = {};

/**
 * Backend service instance or CSR-capable device: {client_id, kind, csr, acl, label?, validity_days?}.
 * Each concurrently connected instance registers its own client_id and key.
 */
api.register = handle('register MQTT client', async (req) => {
  const b = req.body || {};
  const kind = b.kind || 'service';
  const keyMode = b.key_mode || 'csr';
  return provisioning.get().register({
    clientId: String(b.client_id || ''), kind, keyMode, csr: b.csr, acl: b.acl, label: b.label,
    validityDays: b.validity_days, idempotencyKey: requireKey(req), actor: actorOf(req),
    messageAuth: kind === 'device',
  });
});

api.updateAcl = handle('update MQTT ACL', async (req) => provisioning.get().updateAcl(req.params.clientId, req.body || {}));

api.renew = handle('renew MQTT certificate', async (req) => {
  const b = req.body || {};
  return provisioning.get().renew(req.params.clientId, { csr: b.csr, graceSeconds: b.grace_seconds, validityDays: b.validity_days, idempotencyKey: requireKey(req), actor: actorOf(req) });
});

api.rotate = handle('rotate MQTT key', async (req) => {
  const b = req.body || {};
  return provisioning.get().rotate(req.params.clientId, { csr: b.csr, graceSeconds: b.grace_seconds, validityDays: b.validity_days, idempotencyKey: requireKey(req), actor: actorOf(req) });
});

api.revoke = handle('revoke MQTT client', async (req) => provisioning.get().revoke(req.params.clientId, { reason: (req.body || {}).reason || 'unspecified', actor: actorOf(req) }));

api.status = handle('read MQTT client', async (req) => provisioning.get().status(req.params.clientId));

api.claimHandover = handle('claim key handover', async (req) => deviceResponse(await provisioning.get().claimHandover((req.body || {}).token, actorOf(req))));

api.confirmHandover = handle('confirm key handover', async (req) => provisioning.get().confirmHandover((req.body || {}).token, actorOf(req)));

// Certificate lifetime: expiry, renewal state, errors (admin page MqttCertificateStatus).
api.certificates = handle('list MQTT certificates', async () => provisioning.get().certificates());

// The client renews at its next check (devices and services renew themselves; the server holds no client key).
api.requestRenewal = handle('request MQTT certificate renewal', async (req) => {
  const b = req.body || {};
  if (b.rotate_key != null && typeof b.rotate_key !== 'boolean') throw badRequest('rotate_key must be true or false.');
  return provisioning.get().requestRenewal(req.params.clientId, { actor: actorOf(req), rotateKey: b.rotate_key == null ? null : b.rotate_key });
});

// One renewal of the EXPIRED registered certificate (never a revoked one), within ttl_hours.
api.recoveryTicket = handle('issue MQTT recovery ticket', async (req) => {
  const b = req.body || {};
  const ttl = b.ttl_hours == null ? null : Number(b.ttl_hours);
  if (ttl != null && (!Number.isInteger(ttl) || ttl < 1 || ttl > 720)) throw badRequest('ttl_hours must be 1-720.');
  return provisioning.get().recoveryTicket(req.params.clientId, { actor: actorOf(req), ttlHours: ttl });
});

api.reconcile = handle('reconcile MQTT provisioning', async (req) => provisioning.get().reconcile({ removeOrphans: (req.body || {}).remove_orphans === true }));

module.exports = { saveCertificateMqtt, getCertificateMqtt, api, deviceResponse, getMqttIdentity };
