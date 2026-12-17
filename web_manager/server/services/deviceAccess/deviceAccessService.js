'use strict';
const crypto = require('crypto');
const policy = require('./policy.js');

/**
 * Ghép nối, xác nhận sở hữu, chia sẻ, thu hồi, chuyển chủ thiết bị.
 *
 * Phụ thuộc truyền vào (test thay bằng bản giả):
 *   db            knex
 *   verifyDevice  ({mqtt_pub, mqtt_sub, mqtt_pass}) -> Promise: chỉ resolve khi chính thiết
 *                 bị trả lời {"com":2,"pa":mqtt_pass} trên topic publish của nó. Thiết bị
 *                 kết nối broker bằng chứng chỉ mTLS riêng, nên câu trả lời chứng minh người
 *                 ghép nối biết mật khẩu đang cài trên thiết bị (lấy từ trang setup AP khi cầm
 *                 thiết bị trong tay). Sai mật khẩu -> lỗi 403, không trả lời -> 504.
 *   syncBroker    (accountKey, rule) -> ghi rule ACL của tài khoản (brokerFiles.syncAccountRule)
 *   assignRoom    optional (deviceId, roomId, actor) -> gán phòng (room.controller)
 *
 * Chủ sở hữu được lưu ở cả mqtt_microservice.mqtt_user (mọi code cũ dùng cột này) và
 * device_access (role owner). Thiết bị cũ chưa có dòng device_access: chủ = mqtt_user.
 */
const TABLE = 'mqtt_microservice';
const MAX_FIELD = 40;
const INVITE_TTL_DAYS = 7;
const MAX_INVITE_TTL_DAYS = 30;

class AccessError extends Error {
  constructor(status, code, message) {
    super(message || code);
    this.status = status;
    this.code = code;
  }
}

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

function field(body, name, required) {
  const v = body[name] == null ? '' : String(body[name]).trim();
  if (required && !v) throw new AccessError(400, 'invalid_input', name + ' là bắt buộc.');
  if (v.length > MAX_FIELD) throw new AccessError(400, 'invalid_input', name + ' tối đa ' + MAX_FIELD + ' ký tự.');
  return v;
}

function readPairing(body) {
  const d = {
    mqtt_id: field(body, 'mqtt_id', true),
    mqtt_pub: field(body, 'mqtt_pub', true),
    mqtt_sub: field(body, 'mqtt_sub', true),
    mqtt_pass: field(body, 'mqtt_pass', false),
    content: field(body, 'content', false),
  };
  if (!/^[A-Za-z0-9_.-]+$/.test(d.mqtt_id)) throw new AccessError(400, 'invalid_input', 'mqtt_id chỉ gồm chữ, số, . _ -');
  if (/[+#]/.test(d.mqtt_pub) || /[+#]/.test(d.mqtt_sub)) throw new AccessError(400, 'invalid_input', 'Topic thiết bị không được chứa + hoặc #.');
  return d;
}

function createDeviceAccessService({ db, verifyDevice, syncBroker, assignRoom = null, now = () => new Date(), log = console }) {
  // ---- lookups ----
  async function device(id) {
    return db(TABLE).where({ mqtt_microservice_id: Number(id) || 0, deleteflag: 0 }).first();
  }

  // Role of the account on the device, or null.
  async function roleOf(account, deviceRow) {
    if (!deviceRow) return null;
    if (deviceRow.mqtt_user === account) return 'owner';
    const row = await db('device_access').where({ mqtt_microservice_id: deviceRow.mqtt_microservice_id, account_key: account, status: 'active' }).first();
    return row ? row.role : null;
  }

  async function requireRole(account, id, min) {
    const d = await device(id);
    const role = await roleOf(account, d);
    if (!d || !role) throw new AccessError(404, 'not_found', 'Không tìm thấy thiết bị.');
    if (!policy.atLeast(role, min)) throw new AccessError(403, 'forbidden', 'Cần quyền ' + min + ' trên thiết bị.');
    return { device: d, role };
  }

  // Devices the account owns or that are shared with it, with its role.
  async function listAccessible(account) {
    const owned = await db(TABLE).where({ mqtt_user: account, deleteflag: 0 });
    const shared = await db('device_access as a').join(TABLE + ' as m', 'm.mqtt_microservice_id', 'a.mqtt_microservice_id')
      .where({ 'a.account_key': account, 'a.status': 'active', 'm.deleteflag': 0 })
      .whereNot('m.mqtt_user', account)
      .select('m.*', 'a.role as access_role');
    const out = owned.map((d) => Object.assign({}, d, { role: 'owner' }))
      .concat(shared.map((d) => { const r = Object.assign({}, d, { role: d.access_role }); delete r.access_role; return r; }));
    return out.sort((a, b) => a.mqtt_microservice_id - b.mqtt_microservice_id);
  }

  // ---- broker ----
  async function accountRule(account) {
    const rows = (await listAccessible(account)).map((d) => ({
      mqtt_microservice_id: d.mqtt_microservice_id, role: d.role, mqtt_pub: d.mqtt_pub, mqtt_sub: d.mqtt_sub, mqtt_id: d.mqtt_id,
    }));
    return policy.buildAccountRule(rows);
  }

  // Recomputes the account's broker ACL from the database (idempotent; safe to retry).
  async function syncAccount(account) {
    try {
      const rule = await accountRule(account);
      await syncBroker(account, rule);
      return { account, synced: true, publish: rule.publish, subscribe: rule.subscribe };
    } catch (error) {
      log.warn('[DeviceAccess] Broker ACL sync failed for ' + account + ': ' + error.message);
      return { account, synced: false, error: error.message };
    }
  }

  // ---- pairing ----
  async function pair(account, userId, body) {
    const d = readPairing(body || {});
    const other = await db(TABLE).where({ mqtt_pub: d.mqtt_pub, deleteflag: 0 }).whereNot({ mqtt_user: account }).first();
    if (other) {
      throw new AccessError(409, 'already_owned', 'Thiết bị đã có chủ. Chủ hiện tại cần chuyển quyền sở hữu hoặc gỡ thiết bị trước.');
    }
    try {
      await verifyDevice({ mqtt_pub: d.mqtt_pub, mqtt_sub: d.mqtt_sub, mqtt_pass: d.mqtt_pass });
    } catch (error) {
      await db('device_pairings').insert({ account_key: account, mqtt_id: d.mqtt_id, mqtt_pub: d.mqtt_pub, mqtt_sub: d.mqtt_sub, status: 'failed', error: String(error.message).slice(0, 255), created_at: now() });
      throw new AccessError(error.status === 403 ? 403 : 504, error.status === 403 ? 'wrong_device_password' : 'device_not_responding', error.message);
    }
    const id = await db.transaction(async (trx) => {
      const taken = await trx(TABLE).where({ mqtt_pub: d.mqtt_pub, deleteflag: 0 }).whereNot({ mqtt_user: account }).forUpdate().first();
      if (taken) throw new AccessError(409, 'already_owned', 'Thiết bị vừa được tài khoản khác ghép nối.');
      const existing = await trx(TABLE).where({ mqtt_user: account, mqtt_pub: d.mqtt_pub, deleteflag: 0 }).forUpdate().first();
      const stamp = now();
      let deviceId;
      if (existing) {
        await trx(TABLE).where({ mqtt_microservice_id: existing.mqtt_microservice_id }).update({
          content: d.content || existing.content || d.mqtt_id, mqtt_id: d.mqtt_id, mqtt_sub: d.mqtt_sub, mqtt_pass: d.mqtt_pass,
          claimed_at: stamp, updated_at: stamp, id_updated: userId,
        });
        deviceId = existing.mqtt_microservice_id;
      } else {
        const ins = await trx(TABLE).insert({
          content: d.content || d.mqtt_id, mqtt_pub: d.mqtt_pub, mqtt_sub: d.mqtt_sub, mqtt_user: account, mqtt_pass: d.mqtt_pass,
          mqtt_id: d.mqtt_id, claimed_at: stamp, created_at: stamp, updated_at: stamp, id_created: userId, id_updated: userId, deleteflag: 0,
        });
        deviceId = Array.isArray(ins) ? ins[0] : ins;
        if (deviceId && typeof deviceId === 'object') deviceId = deviceId.mqtt_microservice_id;
      }
      // Earlier shares of a device that changed hands outside this flow are dropped.
      const owner = await trx('device_access').where({ mqtt_microservice_id: deviceId, account_key: account, status: 'active' }).first();
      if (owner) await trx('device_access').where({ device_access_id: owner.device_access_id }).update({ role: 'owner', updated_at: stamp });
      else await trx('device_access').insert({ mqtt_microservice_id: deviceId, account_key: account, role: 'owner', status: 'active', granted_by: account, source: 'pairing', created_at: stamp });
      await trx('device_pairings').insert({ account_key: account, mqtt_id: d.mqtt_id, mqtt_pub: d.mqtt_pub, mqtt_sub: d.mqtt_sub, status: 'confirmed', mqtt_microservice_id: deviceId, created_at: stamp });
      return deviceId;
    });
    let room = null;
    if (body.room_id && assignRoom) {
      try {
        room = await assignRoom(id, Number(body.room_id), account);
      } catch (error) {
        room = { assigned: false, error: error.message };
      }
    }
    const broker = await syncAccount(account);
    return { mqtt_microservice_id: id, role: 'owner', confirmed: true, room, broker };
  }

  // ---- sharing ----
  async function members(account, id) {
    const { device: d } = await requireRole(account, id, 'manager');
    const rows = await db('device_access').where({ mqtt_microservice_id: d.mqtt_microservice_id, status: 'active' }).orderBy('device_access_id');
    const list = rows.map((r) => ({ account_key: r.account_key, role: r.role, source: r.source, granted_by: r.granted_by, created_at: r.created_at }));
    if (!list.some((r) => r.account_key === d.mqtt_user)) list.unshift({ account_key: d.mqtt_user, role: 'owner', source: 'legacy' });
    const invitations = await db('device_invitations').where({ mqtt_microservice_id: d.mqtt_microservice_id, status: 'pending' })
      .where('expires_at', '>', now()).select('device_invitation_id', 'role', 'invitee_hint', 'created_by', 'expires_at');
    return { members: list, invitations };
  }

  // Returns the token once; only its SHA-256 is stored. role 'owner' = transfer offer.
  async function invite(account, id, { role, invitee_hint: hint, ttl_days: ttl } = {}) {
    const { device: d, role: actor } = await requireRole(account, id, 'manager');
    if (role === 'owner') {
      if (actor !== 'owner') throw new AccessError(403, 'forbidden', 'Chỉ chủ sở hữu được chuyển quyền sở hữu.');
    } else if (!policy.canInvite(actor, role)) {
      throw new AccessError(403, 'forbidden', 'Không được mời với vai trò ' + role + '.');
    }
    const days = ttl === undefined || ttl === null || ttl === '' ? INVITE_TTL_DAYS : Number(ttl);
    if (!Number.isInteger(days) || days < 1 || days > MAX_INVITE_TTL_DAYS) throw new AccessError(400, 'invalid_input', 'ttl_days 1..' + MAX_INVITE_TTL_DAYS);
    const token = crypto.randomBytes(24).toString('base64url');
    const expires = new Date(now().getTime() + days * 86400000);
    if (role === 'owner') {
      // One open transfer at a time.
      await db('device_invitations').where({ mqtt_microservice_id: d.mqtt_microservice_id, role: 'owner', status: 'pending' }).update({ status: 'cancelled' });
    }
    await db('device_invitations').insert({
      mqtt_microservice_id: d.mqtt_microservice_id, token_hash: sha256(token), role, created_by: account,
      invitee_hint: hint ? String(hint).slice(0, 120) : null, status: 'pending', expires_at: expires, created_at: now(),
    });
    return { token, role, expires_at: expires, mqtt_microservice_id: d.mqtt_microservice_id };
  }

  async function cancelInvite(account, invitationId) {
    const inv = await db('device_invitations').where({ device_invitation_id: Number(invitationId) || 0, status: 'pending' }).first();
    if (!inv) throw new AccessError(404, 'not_found', 'Không tìm thấy lời mời.');
    const { role: actor } = await requireRole(account, inv.mqtt_microservice_id, 'manager');
    if (inv.created_by !== account && actor !== 'owner') throw new AccessError(403, 'forbidden', 'Chỉ người mời hoặc chủ sở hữu được hủy.');
    await db('device_invitations').where({ device_invitation_id: inv.device_invitation_id }).update({ status: 'cancelled' });
    return { cancelled: true };
  }

  async function accept(account, token) {
    if (!token || typeof token !== 'string' || token.length > 100) throw new AccessError(400, 'invalid_input', 'Thiếu mã mời.');
    const affected = new Set([account]);
    const result = await db.transaction(async (trx) => {
      const inv = await trx('device_invitations').where({ token_hash: sha256(token) }).forUpdate().first();
      if (!inv || inv.status !== 'pending') throw new AccessError(404, 'invalid_invitation', 'Mã mời không hợp lệ hoặc đã dùng.');
      if (new Date(inv.expires_at) <= now()) throw new AccessError(410, 'invitation_expired', 'Mã mời đã hết hạn.');
      const d = await trx(TABLE).where({ mqtt_microservice_id: inv.mqtt_microservice_id, deleteflag: 0 }).forUpdate().first();
      if (!d) throw new AccessError(404, 'not_found', 'Thiết bị không còn tồn tại.');
      // The inviter must still hold the rights it used.
      const inviterRole = d.mqtt_user === inv.created_by ? 'owner'
        : ((await trx('device_access').where({ mqtt_microservice_id: d.mqtt_microservice_id, account_key: inv.created_by, status: 'active' }).first()) || {}).role;
      if (inv.role === 'owner' ? inviterRole !== 'owner' : !policy.canInvite(inviterRole, inv.role)) {
        throw new AccessError(403, 'inviter_lost_rights', 'Người mời không còn quyền chia sẻ thiết bị này.');
      }
      if (d.mqtt_user === account) throw new AccessError(409, 'already_owner', 'Bạn đã là chủ thiết bị.');
      const stamp = now();
      await trx('device_invitations').where({ device_invitation_id: inv.device_invitation_id }).update({ status: 'accepted', accepted_by: account, accepted_at: stamp });
      if (inv.role === 'owner') {
        const previous = d.mqtt_user;
        affected.add(previous);
        await trx(TABLE).where({ mqtt_microservice_id: d.mqtt_microservice_id }).update({ mqtt_user: account, claimed_at: stamp, updated_at: stamp });
        await trx('device_access').where({ mqtt_microservice_id: d.mqtt_microservice_id, account_key: previous, status: 'active' })
          .update({ status: 'revoked', revoked_at: stamp, revoked_by: account, updated_at: stamp });
        await trx('device_access').where({ mqtt_microservice_id: d.mqtt_microservice_id, account_key: account, status: 'active' })
          .update({ status: 'revoked', revoked_at: stamp, revoked_by: account, updated_at: stamp });
        await trx('device_access').insert({ mqtt_microservice_id: d.mqtt_microservice_id, account_key: account, role: 'owner', status: 'active', granted_by: previous, source: 'transfer', created_at: stamp });
        // Pending invitations were issued under the old owner.
        await trx('device_invitations').where({ mqtt_microservice_id: d.mqtt_microservice_id, status: 'pending' }).update({ status: 'cancelled' });
        return { mqtt_microservice_id: d.mqtt_microservice_id, role: 'owner', transferred_from: previous };
      }
      const current = await trx('device_access').where({ mqtt_microservice_id: d.mqtt_microservice_id, account_key: account, status: 'active' }).first();
      if (current) {
        // Never downgrade through an invitation.
        if (policy.rank(inv.role) > policy.rank(current.role)) {
          await trx('device_access').where({ device_access_id: current.device_access_id }).update({ role: inv.role, granted_by: inv.created_by, updated_at: stamp });
        }
        return { mqtt_microservice_id: d.mqtt_microservice_id, role: policy.rank(inv.role) > policy.rank(current.role) ? inv.role : current.role };
      }
      await trx('device_access').insert({ mqtt_microservice_id: d.mqtt_microservice_id, account_key: account, role: inv.role, status: 'active', granted_by: inv.created_by, source: 'invite', created_at: stamp });
      return { mqtt_microservice_id: d.mqtt_microservice_id, role: inv.role };
    });
    result.broker = await Promise.all([...affected].map(syncAccount));
    return result;
  }

  async function revoke(account, id, target) {
    const { device: d, role: actor } = await requireRole(account, id, 'view');
    const self = target === account;
    const targetRole = await roleOf(target, d);
    if (!targetRole) throw new AccessError(404, 'not_found', 'Tài khoản không có quyền trên thiết bị.');
    if (!policy.canRevoke(actor, targetRole, self)) {
      throw new AccessError(403, 'forbidden', targetRole === 'owner' ? 'Chủ sở hữu phải chuyển quyền trước khi rời.' : 'Không được thu hồi quyền này.');
    }
    const stamp = now();
    await db('device_access').where({ mqtt_microservice_id: d.mqtt_microservice_id, account_key: target, status: 'active' })
      .update({ status: 'revoked', revoked_at: stamp, revoked_by: account, updated_at: stamp });
    const broker = await syncAccount(target);
    // The device password ("pa") is not rotated: a revoked user who saw it can still use
    // LAN control until the owner changes it on the device (docs, DeviceAccess.md).
    return { revoked: true, account_key: target, broker };
  }

  // Owner deleted the device (mqttDevice.controller deleteDevice): drop every share.
  async function onDeviceDeleted(id, ownerAccount) {
    const rows = await db('device_access').where({ mqtt_microservice_id: Number(id), status: 'active' });
    if (ownerAccount) rows.push({ account_key: ownerAccount });
    const stamp = now();
    await db('device_access').where({ mqtt_microservice_id: Number(id), status: 'active' }).update({ status: 'revoked', revoked_at: stamp, updated_at: stamp });
    await db('device_invitations').where({ mqtt_microservice_id: Number(id), status: 'pending' }).update({ status: 'cancelled' });
    return Promise.all([...new Set(rows.map((r) => r.account_key))].map(syncAccount));
  }

  return { roleOf, requireRole, listAccessible, accountRule, syncAccount, pair, members, invite, cancelInvite, accept, revoke, onDeviceDeleted, device };
}

module.exports = { createDeviceAccessService, AccessError };
