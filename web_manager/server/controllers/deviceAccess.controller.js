'use strict';
const fs = require('fs');
const path = require('path');
const access = require('../services/deviceAccess/index.js');
const { AccessError } = require('../services/deviceAccess/deviceAccessService.js');
const brokerFiles = require('../services/brokerFiles.js');
const { getCertificatePaths, issueClientCertificate } = require('../services/mqttPki.js');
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

ctrl.pair = handle('pair device', async (req) => {
  const b = body(req);
  const result = await access.pair(account(req), req.currentUser.users_id, Object.assign({}, b, { room_id: null }));
  if (b.room_id) result.room = await callRoomHandler(req, b.room_id, result.mqtt_microservice_id);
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
 * Direct MQTTS for the user account (item 10): an ECDSA P-256 client certificate with
 * CN "acc_<account>" signed by the broker CA, registered in mqtt_device_certs.json
 * and mqtt_client_ids.json; its ACL is the account rule (subscribe pub topics of every
 * device it may view, publish sub topics of every device it may control).
 * The private key is returned once and not kept by the API response afterwards.
 * rotate: true replaces an existing certificate (the old fingerprint stops working at
 * the next connection).
 */
ctrl.mqttCredentials = handle('issue MQTT credentials', async (req) => {
  const acct = account(req);
  const clientId = access.policy.accountClientId(acct);
  const certDir = process.env.MQTT_CERTS;
  if (!certDir) throw new AccessError(503, 'broker_not_configured', 'MQTT_CERTS chưa được cấu hình trên máy chủ.');
  const certDirectory = path.resolve(certDir);
  const brokerDir = path.dirname(certDirectory);
  const paths = getCertificatePaths(certDirectory, clientId);
  const exists = [paths.certificate, paths.privateKey, paths.deviceKey].some(fs.existsSync);
  if (exists && body(req).rotate !== true) {
    throw new AccessError(409, 'already_issued', 'Tài khoản đã có chứng chỉ MQTT. Gửi rotate: true để cấp lại.');
  }
  const backup = {};
  if (exists) {
    for (const key of ['certificate', 'privateKey', 'deviceKey']) {
      if (fs.existsSync(paths[key])) { backup[key] = fs.readFileSync(paths[key]); fs.rmSync(paths[key]); }
    }
  }
  const created = [];
  try {
    const issued = issueClientCertificate(certDirectory, clientId, created);
    brokerFiles.updateBrokerFiles(brokerDir, ['deviceCerts', 'clientIds'], (s) => {
      brokerFiles.upsertEntry(s.deviceCerts.devices, 'clientId', clientId, { clientId, fingerprint256: issued.fingerprint256 });
      brokerFiles.upsertEntry(s.clientIds.clients, 'clientId', clientId, { clientId, username: clientId, label: 'Tài khoản ' + acct });
    });
    const broker = await access.syncAccount(acct);
    return {
      clientId,
      fingerprint256: issued.fingerprint256,
      caCertificate: issued.files.caCertificate.content,
      certificate: issued.files.certificate.content,
      privateKey: issued.files.privateKey.content,
      broker,
      note: 'Kết nối mqtts tới broker với clientId này và chứng chỉ trên. Lưu khóa riêng ngay: API không trả lại khóa này lần nữa.',
    };
  } catch (error) {
    created.forEach((f) => fs.rmSync(f, { force: true }));
    Object.keys(backup).forEach((key) => fs.writeFileSync(paths[key], backup[key], { mode: 0o600 }));
    throw error;
  } finally {
    fs.rmSync(paths.csr, { force: true });
    fs.rmSync(paths.ext, { force: true });
  }
});

module.exports = ctrl;
