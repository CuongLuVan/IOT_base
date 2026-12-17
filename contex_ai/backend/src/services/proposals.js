'use strict';
const { nowMs, nowIso, toDbDate } = require('../lib/time');
const { uid } = require('../lib/ids');
const { zoneClimate } = require('./aggregation');
const { clampSetpoint } = require('./ruleEngine');

const OPEN = ['PENDING', 'NOTIFIED', 'SNOOZED'];
const ACTIVE = [...OPEN, 'ACCEPTED', 'EXECUTING'];
const FINAL = ['REJECTED', 'EXPIRED', 'COMPLETED', 'COMPLETED_UNVERIFIED', 'FAILED', 'CANCELLED'];

class ProposalError extends Error { constructor(status, code, msg) { super(msg || code); this.status = status; this.code = code; } }

function createProposalService(ctx) {
  const { db } = ctx;

  // Optimistic-locking transition: only succeeds if status (and version) still match.
  async function transition(id, from, patch, expectedVersion) {
    const q = db('adjustment_proposals').where({ id }).whereIn('status', from);
    if (expectedVersion !== undefined) q.andWhere({ version: expectedVersion });
    const n = await q.update({ ...patch, version: db.raw('version + 1'), updated_at: nowIso() });
    if (n) {
      const p = await db('adjustment_proposals').where({ id }).first();
      ctx.bus.emit('proposal', { id, zone_id: p.zone_id, status: p.status });
      await ctx.audit({ action: `proposal.${String(p.status).toLowerCase()}`, objectType: 'proposal', objectId: id, details: patch });
    }
    return n === 1;
  }

  async function operatorsFor(zoneId) {
    return db('zone_operators as zo').join('users as u', 'u.id', 'zo.user_id')
      .where({ 'zo.zone_id': zoneId, 'zo.is_active': true, 'u.is_active': true }).orderBy('zo.priority', 'asc').select('u.id', 'u.display_name', 'zo.priority');
  }
  async function triedUsers(proposalId) {
    const rows = await db('notifications').where({ proposal_id: proposalId, kind: 'proposal' }).select('user_id');
    return rows.map((r) => r.user_id);
  }
  async function nextOperator(zoneId, proposalId) {
    const tried = new Set(await triedUsers(proposalId));
    return (await operatorsFor(zoneId)).find((o) => !tried.has(o.id)) || null;
  }

  async function notifyAssigned(p, user) {
    const zone = await db('zones').where({ id: p.zone_id }).first();
    const copy = ctx.notifier.proposalCopy(p, zone, p.room_temperature_at_creation);
    await ctx.notifier.toUser(user.id, { proposalId: p.id, kind: 'proposal', title: copy.title, body: copy.body, data: { actions: copy.actions } });
  }

  async function hasActive(zoneId) {
    return db('adjustment_proposals').where({ zone_id: zoneId }).whereIn('status', ACTIVE).first();
  }

  // Create from a validated recommendation. Returns proposal or null when blocked.
  async function create({ zone, settings, analysisId, rec, climate, device }) {
    if (await hasActive(zone.id)) return null;
    const now = nowMs();
    const ttl = settings.proposal_ttl_sec * 1000;
    const id = uid('prop');
    await db('adjustment_proposals').insert({
      id, zone_id: zone.id, ac_device_id: device.id, analysis_id: analysisId,
      current_setpoint: rec.current_setpoint, recommended_setpoint: rec.recommended_setpoint,
      room_temperature_at_creation: climate.temperature, reason: rec.reason, confidence: rec.confidence,
      status: 'PENDING', version: 0, reassign_count: 0,
      expires_at: toDbDate(now + ttl * (settings.max_reassign + 1)), final_expires_at: toDbDate(now + ttl * (settings.max_reassign + 1)),
      created_at: toDbDate(now), updated_at: toDbDate(now),
    });
    await ctx.audit({ action: 'proposal.created', objectType: 'proposal', objectId: id, details: { zone: zone.id, from: rec.current_setpoint, to: rec.recommended_setpoint, confidence: rec.confidence } });
    const op = await nextOperator(zone.id, id);
    if (!op) {
      await db('adjustment_proposals').where({ id }).update({ status_note: 'no_operator' });
      await ctx.notifier.toAdmins({ proposalId: id, title: `Chưa có người phụ trách cho ${zone.name}`, body: 'Có đề xuất điều chỉnh điều hòa nhưng khu vực chưa có AC Operator.' });
    } else {
      await transition(id, ['PENDING'], { status: 'NOTIFIED', assigned_user_id: op.id, turn_expires_at: toDbDate(now + ttl) });
      await notifyAssigned(await get(id), op);
    }
    return get(id);
  }

  const get = (id) => db('adjustment_proposals').where({ id }).first();

  async function canDecide(user, p) {
    if (user.role === 'admin') return true;
    if (user.role !== 'ac_operator') return false;
    const link = await db('zone_operators').where({ zone_id: p.zone_id, user_id: user.id, is_active: true }).first();
    return Boolean(link);
  }

  // Safety checks right before the command is sent (info.md §10.8, §11, §9).
  async function revalidate(p, settings) {
    const now = nowMs();
    if (settings.control_locked) return 'control_locked';
    if (settings.override_until && Date.parse(settings.override_until) > now) return 'manual_override_active';
    const device = await db('ac_devices').where({ id: p.ac_device_id }).first();
    if (!device) return 'no_ac_device';
    const climate = await zoneClimate(db, p.zone_id, settings, now);
    if (climate.quality !== 'good') return `sensor_${climate.quality}`;
    if (Math.abs(climate.temperature - p.room_temperature_at_creation) > settings.reeval_temp_delta) return 'temperature_changed';
    if (device.current_setpoint !== null && device.current_setpoint !== p.current_setpoint) return 'setpoint_changed';
    const clamped = clampSetpoint(p.recommended_setpoint, { current_setpoint: device.current_setpoint ?? p.current_setpoint, ...settings });
    if (clamped !== p.recommended_setpoint) return 'outside_safety_limits';
    const running = await db('ac_commands').where({ ac_device_id: device.id }).whereIn('status', ['SENT', 'PENDING']).first();
    if (running) return 'command_in_progress';
    return null;
  }

  async function accept(user, id, version) {
    const p = await get(id);
    if (!p) throw new ProposalError(404, 'not_found');
    if (!(await canDecide(user, p))) throw new ProposalError(403, 'forbidden', 'Bạn không có quyền xác nhận đề xuất này');
    if (!['NOTIFIED', 'SNOOZED'].includes(p.status)) throw new ProposalError(409, 'invalid_state', `Đề xuất đang ở trạng thái ${p.status}`);
    // Atomic claim: concurrent second confirmer loses (version/status mismatch).
    const won = await transition(id, ['NOTIFIED', 'SNOOZED'], { status: 'ACCEPTED' }, version === undefined ? p.version : version);
    if (!won) throw new ProposalError(409, 'already_decided', 'Đề xuất đã được xử lý bởi người khác');
    await db('adjustment_confirmations').insert({ proposal_id: id, user_id: user.id, decision: 'accept', confirmed_at: nowIso() });
    return execute(await get(id), user);
  }

  async function execute(p, user) {
    const settings = await ctx.getZoneSettings(p.zone_id);
    const problem = await revalidate(p, settings);
    if (problem) {
      await transition(p.id, ['ACCEPTED'], { status: 'CANCELLED', status_note: `revalidate:${problem}` });
      await ctx.notifier.toUser(user.id, { kind: 'info', title: 'Đề xuất đã bị hủy', body: `Dữ liệu thay đổi trước khi gửi lệnh (${problem}). Hệ thống sẽ đánh giá lại.` });
      return get(p.id);
    }
    const device = await db('ac_devices').where({ id: p.ac_device_id }).first();
    const zone = settings.zone;
    const cmdId = uid('cmd');
    try { // no history, no command (info.md §18): the insert must succeed first
      await db('ac_commands').insert({ id: cmdId, proposal_id: p.id, ac_device_id: device.id, status: 'PENDING', requested_by: user.id,
        command_payload: JSON.stringify({ temperature: p.recommended_setpoint }) });
    } catch (e) {
      await transition(p.id, ['ACCEPTED'], { status: 'FAILED', status_note: 'db_error_before_send' });
      return get(p.id);
    }
    await transition(p.id, ['ACCEPTED'], { status: 'EXECUTING' });
    try {
      const sent = await ctx.ac.send(device, zone, { command_id: cmdId, temperature: p.recommended_setpoint, requested_by: user.id, proposal_id: p.id });
      await db('ac_commands').where({ id: cmdId }).update({ status: 'SENT', sent_at: nowIso(), attempts: 1, command_payload: JSON.stringify(sent.payload) });
      // awaitAck (IR bridge): stays SENT until the bridge acks (irBridge.handleAck) or tick() times out.
      if (!device.supports_feedback && !sent.awaitAck) { // one-way device: never claim verified completion
        await db('ac_commands').where({ id: cmdId }).update({ status: 'SENT_UNVERIFIED', executed_at: nowIso() });
        await db('ac_devices').where({ id: device.id }).update({ current_setpoint: p.recommended_setpoint });
        await transition(p.id, ['EXECUTING'], { status: 'COMPLETED_UNVERIFIED', status_note: 'no_device_feedback' });
      }
    } catch (e) {
      await db('ac_commands').where({ id: cmdId }).update({ status: 'FAILED', error_message: String(e.message).slice(0, 500) });
      await transition(p.id, ['EXECUTING'], { status: 'FAILED', status_note: String(e.message).slice(0, 200) });
      await ctx.notifier.toAdmins({ proposalId: p.id, title: 'Gửi lệnh điều hòa thất bại', body: `${zone.name}: ${e.message}` });
    }
    return get(p.id);
  }

  async function reject(user, id, reason) {
    const p = await get(id);
    if (!p) throw new ProposalError(404, 'not_found');
    if (!(await canDecide(user, p))) throw new ProposalError(403, 'forbidden');
    const won = await transition(id, ['NOTIFIED', 'SNOOZED'], { status: 'REJECTED', status_note: reason || null }, p.version);
    if (!won) throw new ProposalError(409, 'already_decided');
    await db('adjustment_confirmations').insert({ proposal_id: id, user_id: user.id, decision: 'reject', reason: reason || null, confirmed_at: nowIso() });
    return get(id);
  }

  async function snooze(user, id) {
    const p = await get(id);
    if (!p) throw new ProposalError(404, 'not_found');
    if (!(await canDecide(user, p))) throw new ProposalError(403, 'forbidden');
    if (p.status !== 'NOTIFIED') throw new ProposalError(409, 'invalid_state');
    const already = await db('notifications').where({ proposal_id: id, user_id: user.id, kind: 'reminder' }).first();
    if (already) throw new ProposalError(409, 'already_snoozed', 'Chỉ được hoãn một lần');
    const s = await ctx.getZoneSettings(p.zone_id);
    const until = toDbDate(Math.min(nowMs() + s.snooze_duration_sec * 1000, Date.parse(p.turn_expires_at || p.final_expires_at)));
    const won = await transition(id, ['NOTIFIED'], { status: 'SNOOZED', snoozed_until: until }, p.version);
    if (!won) throw new ProposalError(409, 'already_decided');
    return get(id);
  }

  async function cancel(user, id, reason) {
    if (user && user.role !== 'admin') throw new ProposalError(403, 'forbidden', 'Chỉ quản trị viên được hủy');
    const ok = await transition(id, [...OPEN, 'ACCEPTED'], { status: 'CANCELLED', status_note: reason || 'cancelled_by_admin' });
    if (!ok) throw new ProposalError(409, 'invalid_state');
    return get(id);
  }

  async function cancelOpenForZone(zoneId, note) {
    const rows = await db('adjustment_proposals').where({ zone_id: zoneId }).whereIn('status', OPEN);
    for (const r of rows) await transition(r.id, OPEN, { status: 'CANCELLED', status_note: note });
    return rows.length;
  }

  // Re-evaluate pending proposals when sensors move a lot while waiting for confirmation.
  async function reevaluateZone(zoneId) {
    const open = await db('adjustment_proposals').where({ zone_id: zoneId }).whereIn('status', OPEN);
    if (!open.length) return 0;
    const s = await ctx.getZoneSettings(zoneId);
    const c = await zoneClimate(db, zoneId, s);
    let n = 0;
    for (const p of open) {
      const bad = c.quality !== 'good' || Math.abs(c.temperature - p.room_temperature_at_creation) > s.reeval_temp_delta || s.control_locked;
      if (bad && (await transition(p.id, OPEN, { status: 'CANCELLED', status_note: 'reevaluate:conditions_changed' }))) n++;
    }
    return n;
  }

  // Timers: snooze wake-up, response timeout -> next person / expire, command timeout.
  async function tick(now = nowMs()) {
    const out = { woke: 0, reassigned: 0, expired: 0, failed: 0 };
    const nowDb = toDbDate(now);
    for (const p of await db('adjustment_proposals').where({ status: 'SNOOZED' }).andWhere('snoozed_until', '<=', nowDb)) {
      if (await transition(p.id, ['SNOOZED'], { status: 'NOTIFIED', snoozed_until: null }, p.version)) {
        out.woke++;
        const zone = await db('zones').where({ id: p.zone_id }).first();
        const copy = ctx.notifier.proposalCopy(p, zone, p.room_temperature_at_creation);
        await ctx.notifier.toUser(p.assigned_user_id, { proposalId: p.id, kind: 'reminder', title: `Nhắc nhẹ: ${copy.title}`, body: copy.body });
      }
    }
    for (const p of await db('adjustment_proposals').whereIn('status', ['NOTIFIED', 'SNOOZED', 'PENDING']).andWhere('turn_expires_at', '<=', nowDb)) {
      const s = await ctx.getZoneSettings(p.zone_id);
      const op = p.reassign_count < s.max_reassign && now < Date.parse(p.final_expires_at) ? await nextOperator(p.zone_id, p.id) : null;
      if (op) {
        const ok = await transition(p.id, ['NOTIFIED', 'SNOOZED', 'PENDING'], {
          status: 'NOTIFIED', assigned_user_id: op.id, reassign_count: p.reassign_count + 1, snoozed_until: null,
          turn_expires_at: toDbDate(now + s.proposal_ttl_sec * 1000),
        }, p.version);
        if (ok) { out.reassigned++; await notifyAssigned(await get(p.id), op); }
      } else if (await transition(p.id, ['NOTIFIED', 'SNOOZED', 'PENDING'], { status: 'EXPIRED', status_note: 'no_response' }, p.version)) {
        out.expired++;
        await ctx.notifier.toAdmins({ proposalId: p.id, kind: 'admin', title: 'Đề xuất điều hòa hết hạn', body: 'Không ai phản hồi đề xuất điều chỉnh điều hòa.' });
      }
    }
    for (const p of await db('adjustment_proposals').whereIn('status', OPEN).andWhere('final_expires_at', '<=', nowDb)) {
      if (await transition(p.id, OPEN, { status: 'EXPIRED', status_note: 'final_expiry' })) out.expired++;
    }
    const cutoff = toDbDate(now - ctx.config.ac.commandTimeoutSec * 1000);
    const maxAttempts = 1 + Math.max(0, ctx.config.ac.commandRetries || 0);
    for (const c of await db('ac_commands').where({ status: 'SENT' }).andWhere('sent_at', '<=', cutoff)) {
      const attempts = c.attempts || 1;
      if (attempts < maxAttempts && await resend(c, attempts)) { out.resent = (out.resent || 0) + 1; continue; }
      await db('ac_commands').where({ id: c.id }).update({ status: 'FAILED', error_message: 'no_response_from_device' });
      if (!c.proposal_id) {
        await ctx.notifier.toAdmins({ title: 'Điều hòa không phản hồi', body: 'Lệnh điều khiển tay đã gửi nhưng thiết bị không xác nhận.' });
        continue;
      }
      if (await transition(c.proposal_id, ['EXECUTING'], { status: 'FAILED', status_note: 'ac_no_response' })) {
        out.failed++;
        await ctx.notifier.toAdmins({ proposalId: c.proposal_id, title: 'Điều hòa không phản hồi', body: 'Lệnh đã gửi nhưng điều hòa không xác nhận. Cần kiểm tra thiết bị.' });
      }
    }
    return out;
  }

  // Same command id, fresh nonce/timestamp (broker replay rules) and, for IR, a fresh cid.
  async function resend(c, attempts) {
    const device = await db('ac_devices').where({ id: c.ac_device_id }).first();
    if (!device) return false;
    const settings = await ctx.getZoneSettings(device.zone_id);
    const prev = JSON.parse(c.command_payload || '{}');
    try {
      const sent = await ctx.ac.send(device, settings.zone, { command_id: c.id, temperature: prev.temperature, requested_by: c.requested_by, proposal_id: c.proposal_id });
      const n = await db('ac_commands').where({ id: c.id, status: 'SENT' }).update({ sent_at: nowIso(), attempts: attempts + 1, command_payload: JSON.stringify({ ...sent.payload, manual: prev.manual }) });
      if (n) await ctx.audit({ action: 'ac.command_resent', objectType: 'ac', objectId: device.id, details: { command_id: c.id, attempt: attempts + 1 } });
      return n > 0;
    } catch (e) {
      await db('ac_commands').where({ id: c.id }).update({ error_message: String(e.message).slice(0, 500) });
      return false;
    }
  }

  return { transition, create, get, accept, reject, snooze, cancel, cancelOpenForZone, reevaluateZone, tick, revalidate, hasActive, operatorsFor, canDecide, OPEN, ACTIVE, FINAL };
}
module.exports = { createProposalService, ProposalError, OPEN, ACTIVE, FINAL };
