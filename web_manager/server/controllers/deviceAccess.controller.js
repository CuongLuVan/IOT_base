'use strict';
const access = require('../services/deviceAccess/index.js');
const { AccessError } = require('../services/deviceAccess/deviceAccessService.js');
const provisioning = require('../services/mqttProvisioning/index.js');
const accountCredentials = require('../services/deviceAccess/accountCredentials.js');
const rooms = require('./room.controller.js');

/**
 * /api/device-access (admin or customer token, isAuthenMutile).
 * Pairing with ownership proof, sharing (invite / accept / revoke / leave),
 * ownership transfer and direct MQTTS access for the user account.
 * See docs/DeviceAccess.md.
 */
const ctrl = {};
const account = (req) => access.policy.accountKey(req.auth.type, req.currentUser.users_id);
const body = (req) => req.body || {};

function fail(res, error, action) {
  if (error instanceof AccessError || error.status) {
    return res.status(error.status || 400).json({ error: error.message, code: error.code || null });
  }
  console.error('[DeviceAccess] ' + action + ' failed:', error.message);
  return res.status(500).json({ error: 'Unable to ' + action + '.' });
}

const handle = (action, fn) => async (req, res) => {
  try {
    const out = await fn(req, res);
    if (!res.headersSent) res.status(200).json(out);
  } catch (error) {
    fail(res, error, action);
  }
};

// rooms.addDevice is an Express handler: run it with the caller's identity so the
// room permission checks and the audit entry stay exactly the same.
function callRoomHandler(req, roomId, deviceId) {
  return new Promise((resolve) => {
    const fakeReq = Object.assign(Object.create(req), { params: { id: String(roomId) }, body: { mqtt_microservice_id: deviceId } });
    const res = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json(payload) { resolve({ assigned: this.statusCode < 300, status: this.statusCode, result: payload }); return this; },
      end() { resolve({ assigned: this.statusCode < 300, status: this.statusCode }); return this; },
    };
    Promise.resolve(rooms.addDevice(fakeReq, res)).catch((e) => resolve({ assigned: false, error: e.message }));
  });
}

// A view-only member never receives the device password ("pa").
function publicDevice(d) {
  const out = Object.assign({}, d);
  if (!access.policy.atLeast(d.role, 'control')) delete out.mqtt_pass;
  return out;
}

ctrl.list = handle('list devices', async (req) => ({ devices: (await access.listAccessible(account(req))).map(publicDevice) }));

async function autoIssueCredentials(req) {
  if (!provisioning.isConfigured()) return { issued: false, reason: 'broker_not_configured' };
  try {
    const out = await credentialsService().ensure(account(req));
    if (out.created) auditCredentials(req, 'auto-issued', out.clientId);
    return { issued: true, created: out.created, clientId: out.clientId, fingerprint256: out.fingerprint256 };
  } catch (error) {
    console.warn('[DeviceAccess] MQTT credentials not issued: ' + error.message);
    return { issued: false, reason: error.message };
  }
}

ctrl.pair = handle('pair device', async (req) => {
  const b = body(req);
  const result = await access.pair(account(req), req.currentUser.users_id, Object.assign({}, b, { room_id: null }));
  if (b.room_id) result.room = await callRoomHandler(req, b.room_id, result.mqtt_microservice_id);
  // First device of the account: issue its MQTTS certificate so the user can connect
  // directly (key kept sealed by web_manager; the page fetches it with mqtt-credentials/get).
  result.mqtt = await autoIssueCredentials(req);
  return result;
});

ctrl.members = handle('list members', async (req) => access.members(account(req), body(req).mqtt_microservice_id));

ctrl.invite = handle('create invitation', async (req) => {
  const b = body(req);
  if (b.role === 'owner') throw new AccessError(400, 'invalid_input', 'Dùng /transfer để chuyển quyền sở hữu.');
  return access.invite(account(req), b.mqtt_microservice_id, b);
});

ctrl.transfer = handle('create transfer', async (req) => {
  const b = body(req);
  return access.invite(account(req), b.mqtt_microservice_id, { role: 'owner', invitee_hint: b.invitee_hint, ttl_days: b.ttl_days || 3 });
});

ctrl.cancelInvite = handle('cancel invitation', async (req) => access.cancelInvite(account(req), body(req).device_invitation_id));

ctrl.accept = handle('accept invitation', async (req) => access.accept(account(req), body(req).token));

ctrl.revoke = handle('revoke access', async (req) => {
  const b = body(req);
  if (!access.policy.ACCOUNT_KEY.test(String(b.account_key || ''))) throw new AccessError(400, 'invalid_input', 'account_key không hợp lệ.');
  return access.revoke(account(req), b.mqtt_microservice_id, b.account_key);
});

ctrl.leave = handle('leave device', async (req) => access.revoke(account(req), body(req).mqtt_microservice_id, account(req)));

ctrl.brokerSync = handle('sync broker ACL', async (req) => access.syncAccount(account(req)));

/**
 * Direct MQTTS for the user account (item 10, docs/DeviceAccess.md): an ECDSA P-256
 * client certificate with CN "acc_<account>" issued through services/mqttProvisioning
 * (PKI service signs, Broker Registry confirms); its ACL is the account rule.
 * web_manager keeps the account key sealed, so the account can fetch it again after
 * a new login (mqtt-credentials/get). rotate: true replaces the certificate and
 * closes the sessions of the old one at once.
 */
function credentialsService() {
  if (!provisioning.isConfigured()) throw new AccessError(503, 'broker_not_configured', 'PKI_URL / BROKER_REGISTRY_URL chưa được cấu hình trên máy chủ.');
  return accountCredentials.fromEnv({
    provisioning: provisioning.get(), syncAccount: access.syncAccount, clientIdOf: access.policy.accountClientId,
  });
}

function auditCredentials(req, action, clientId) {
  console.info('[DeviceAccess] ' + action + ' MQTT credentials of ' + clientId + ' from ' + (req.ip || '?'));
}

ctrl.mqttCredentials = handle('issue MQTT credentials', async (req) => {
  const out = await credentialsService().ensure(account(req), { rotate: body(req).rotate === true });
  auditCredentials(req, out.created ? 'issued' : 'returned', out.clientId);
  return out;
});

// After login: {issued:false} or the certificate; the private key only with include_key.
ctrl.getMqttCredentials = handle('read MQTT credentials', async (req) => {
  const includeKey = body(req).include_key === true;
  const out = await credentialsService().describe(account(req), { includeKey });
  if (includeKey && out.issued) auditCredentials(req, 'downloaded', out.clientId);
  return out;
});

module.exports = ctrl;
