'use strict';
const express = require('express');
const bcrypt = require('bcryptjs');
const rateLimit = require('express-rate-limit');
const config = require('../config');
const { HttpError, sign, revoke, requireAuth, requireRole, canViewZone, needZone } = require('../middleware/auth');
const feedbackSvc = require('../services/feedback');
const presence = require('../services/presence');
const { zoneClimate } = require('../services/aggregation');
const { analyzeZone } = require('../services/analysis');
const { updateZoneSettings } = require('../services/settings');
const { nowIso, nowMs, toDbDate } = require('../lib/time');
const { uid } = require('../lib/ids');
const { buildAdminRouter } = require('./admin');

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const pub = (u) => ({ id: u.id, username: u.username, display_name: u.display_name, email: u.email, role: u.role, zone_id: u.zone_id, is_active: Boolean(u.is_active) });
const parseJson = (s) => { try { return JSON.parse(s); } catch (_) { return null; } };
const stripFb = (f) => ({ id: f.id, zone_id: f.zone_id, feeling: f.feeling, intensity: f.intensity, comment: f.comment, status: f.status, ai_classification: f.ai_classification, ai_confidence: f.ai_confidence, created_at: f.created_at });

function buildRouter(ctx) {
  const r = express.Router();
  const { db } = ctx;
  const auth = requireAuth(ctx);
  const admin = [auth, requireRole('admin')];
  const operatorOrAdmin = [auth, requireRole('admin', 'ac_operator')];
  const zoneGuard = needZone(ctx);

  // ---------- Authentication ----------
  const loginLimiter = rateLimit({ windowMs: 60000, limit: config.rateLimit.loginPerMinute, standardHeaders: true, legacyHeaders: false });
  r.post('/auth/login', loginLimiter, wrap(async (req, res) => {
    const { username, password } = req.body || {};
    const u = username && await db('users').where({ username: String(username), is_active: true }).first();
    const ok = u && await bcrypt.compare(String(password || ''), u.password_hash);
    if (!ok) { await ctx.audit({ action: 'auth.login_failed', details: { username } }); throw new HttpError(401, 'bad_credentials', 'Sai tên đăng nhập hoặc mật khẩu'); }
    await ctx.audit({ userId: u.id, action: 'auth.login' });
    res.json({ token: sign(u), user: pub(u) });
  }));
  r.post('/auth/logout', auth, (req, res) => { revoke(req.token); res.json({ ok: true }); });
  r.get('/auth/me', auth, (req, res) => res.json({ user: pub(req.user) }));

  // ---------- Users ----------
  r.get('/users', ...admin, wrap(async (_req, res) => res.json((await db('users').orderBy('username')).map(pub))));
  r.get('/users/:id', auth, wrap(async (req, res) => {
    if (req.user.role !== 'admin' && req.user.id !== req.params.id) throw new HttpError(403, 'forbidden');
    const u = await db('users').where({ id: req.params.id }).first();
    if (!u) throw new HttpError(404, 'not_found');
    res.json(pub(u));
  }));
  r.post('/users', ...admin, wrap(async (req, res) => {
    const { username, password, display_name, email, role = 'employee', zone_id = null } = req.body || {};
    if (!username || !password || String(password).length < 8) throw new HttpError(400, 'invalid_input', 'username và password (>= 8 ký tự) bắt buộc');
    if (!['admin', 'employee', 'ac_operator'].includes(role)) throw new HttpError(400, 'invalid_role');
    if (await db('users').where({ username }).first()) throw new HttpError(409, 'username_taken');
    const id = uid('user');
    await db('users').insert({ id, username, display_name: display_name || username, email: email || null, password_hash: await bcrypt.hash(String(password), 10), role, zone_id, is_active: true, created_at: nowIso() });
    await ctx.audit({ userId: req.user.id, action: 'user.created', objectType: 'user', objectId: id });
    res.status(201).json(pub(await db('users').where({ id }).first()));
  }));
  r.put('/users/:id', auth, wrap(async (req, res) => {
    const self = req.user.id === req.params.id;
    if (!self && req.user.role !== 'admin') throw new HttpError(403, 'forbidden');
    const patch = {};
    for (const k of ['display_name', 'email']) if (req.body[k] !== undefined) patch[k] = req.body[k];
    if (req.user.role === 'admin') {
      if (req.body.role !== undefined) { if (!['admin', 'employee', 'ac_operator'].includes(req.body.role)) throw new HttpError(400, 'invalid_role'); patch.role = req.body.role; }
      if (req.body.is_active !== undefined) patch.is_active = Boolean(req.body.is_active);
      if (req.body.can_audit !== undefined) patch.can_audit = Boolean(req.body.can_audit);
    }
    if (req.body.password) { if (String(req.body.password).length < 8) throw new HttpError(400, 'weak_password'); patch.password_hash = await bcrypt.hash(String(req.body.password), 10); }
    if (!Object.keys(patch).length) throw new HttpError(400, 'nothing_to_update');
    await db('users').where({ id: req.params.id }).update(patch);
    await ctx.audit({ userId: req.user.id, action: 'user.updated', objectType: 'user', objectId: req.params.id, details: Object.keys(patch) });
    res.json(pub(await db('users').where({ id: req.params.id }).first()));
  }));
  r.put('/users/:id/zone', ...admin, wrap(async (req, res) => {
    if (!(await db('zones').where({ id: req.body.zone_id }).first())) throw new HttpError(404, 'zone_not_found');
    await db('users').where({ id: req.params.id }).update({ zone_id: req.body.zone_id });
    await ctx.audit({ userId: req.user.id, action: 'user.zone_changed', objectType: 'user', objectId: req.params.id, details: { zone_id: req.body.zone_id } });
    res.json({ ok: true });
  }));

  // ---------- Zones & dashboards ----------
  r.get('/zones', auth, wrap(async (req, res) => {
    const ok = [];
    for (const z of await db('zones').orderBy('name')) if (await canViewZone(ctx, req.user, z.id)) ok.push(z);
    res.json(ok.map((z) => ({ id: z.id, office_id: z.office_id, name: z.name, is_meeting_room: Boolean(z.is_meeting_room), timezone: z.timezone, min_setpoint: z.min_setpoint, max_setpoint: z.max_setpoint })));
  }));
  r.get('/zones/:id', auth, zoneGuard, (req, res) => res.json(req.zone));

  r.get('/zones/:id/dashboard', auth, zoneGuard, wrap(async (req, res) => {
    const z = req.zone; const s = await ctx.getZoneSettings(z.id);
    const climate = await zoneClimate(db, z.id, s);
    const votes = await feedbackSvc.zoneConsensus(db, z.id, s);
    const device = await db('ac_devices').where({ zone_id: z.id }).first();
    const isStaff = ['admin', 'ac_operator'].includes(req.user.role);
    const mine = await db('user_feedback').where({ user_id: req.user.id, zone_id: z.id, status: 'active' }).orderBy('created_at', 'desc').first();
    const open = await db('adjustment_proposals').where({ zone_id: z.id }).whereIn('status', ctx.proposals.ACTIVE).orderBy('created_at', 'desc').first();
    const out = {
      zone: { id: z.id, name: z.name },
      climate: { temperature: climate.temperature, humidity: climate.humidity, quality: climate.quality, trend_per_hour: climate.trend_per_hour, as_of: climate.as_of },
      // aggregated only: no identities or comments (info.md §5)
      feedback: { hot_ratio: votes.hot_ratio, cold_ratio: votes.cold_ratio, comfortable_ratio: votes.comfortable_ratio, participant_count: votes.participant_count, participation_ratio: votes.participation_ratio, consensus: votes.consensus, confidence: votes.confidence, counts: votes.counts },
      ac: device ? { id: device.id, setpoint: device.current_setpoint, status: device.status, supports_feedback: Boolean(device.supports_feedback) } : null,
      my_feedback: mine ? { id: mine.id, feeling: mine.feeling, intensity: mine.intensity, created_at: mine.created_at } : null,
      proposal: open ? { id: open.id, status: open.status, current_setpoint: open.current_setpoint, recommended_setpoint: open.recommended_setpoint, reason: open.reason, confidence: open.confidence } : null,
    };
    if (isStaff) {
      const sensors = await db('sensors').where({ zone_id: z.id });
      out.sensors = sensors.map((x) => ({ id: x.id, device_id: x.device_id, status: x.status, last_seen_at: x.last_seen_at, battery: x.last_battery, location_label: x.location_label }));
      out.climate.sensors_used = climate.used; out.climate.outliers = climate.outliers;
      out.settings = { min_setpoint: s.min_setpoint, max_setpoint: s.max_setpoint, control_locked: s.control_locked, override_until: s.override_until };
    }
    res.json(out);
  }));

  r.post('/zones/:id/control-lock', ...operatorOrAdmin, wrap(async (req, res) => {
    const zoneId = req.params.id;
    if (!(await canViewZone(ctx, req.user, zoneId))) throw new HttpError(403, 'forbidden');
    const locked = Boolean(req.body && req.body.locked);
    await updateZoneSettings(db, zoneId, { control_locked: locked ? 1 : 0 }, req.user.id, nowIso());
    if (locked) await ctx.proposals.cancelOpenForZone(zoneId, 'control_locked');
    await ctx.audit({ userId: req.user.id, action: locked ? 'zone.locked' : 'zone.unlocked', objectType: 'zone', objectId: zoneId });
    res.json({ zone_id: zoneId, control_locked: locked });
  }));

  // ---------- Presence (meeting room) ----------
  r.post('/presence/check-in', auth, wrap(async (req, res) => {
    const z = await db('zones').where({ id: req.body && req.body.zone_id }).first();
    if (!z) throw new HttpError(404, 'zone_not_found');
    if (!z.is_meeting_room) throw new HttpError(400, 'not_meeting_room', 'Chỉ check-in phòng họp');
    const mins = Number(req.body.minutes) > 0 ? Math.min(Number(req.body.minutes), 480) : 120;
    await presence.checkIn(db, req.user.id, z.id, mins);
    res.json({ ok: true });
  }));
  r.post('/presence/check-out', auth, wrap(async (req, res) => { await presence.checkOut(db, req.user.id); res.json({ ok: true }); }));

  // ---------- Feedback ----------
  r.post('/feedback', auth, wrap(async (req, res) => res.status(201).json(stripFb(await feedbackSvc.submit(ctx, req.user, req.body || {})))));
  r.get('/feedback/history', auth, wrap(async (req, res) => {
    res.json((await db('user_feedback').where({ user_id: req.user.id }).orderBy('created_at', 'desc').limit(100)).map(stripFb));
  }));
  r.put('/feedback/:id', auth, wrap(async (req, res) => res.json(stripFb(await feedbackSvc.update(ctx, req.user, req.params.id, req.body || {})))));
  r.delete('/feedback/:id', auth, wrap(async (req, res) => { await feedbackSvc.withdraw(ctx, req.user, req.params.id); res.json({ ok: true }); }));
  // Raw feedback with identity: auditors only; every read is logged (info.md §5/§16).
  r.get('/audit/feedback', auth, wrap(async (req, res) => {
    if (!req.user.can_audit) throw new HttpError(403, 'forbidden', 'Cần quyền audit');
    const q = db('user_feedback').orderBy('created_at', 'desc').limit(200);
    if (req.query.zone_id) q.where({ zone_id: req.query.zone_id });
    await ctx.audit({ userId: req.user.id, action: 'audit.read_feedback', objectType: 'zone', objectId: req.query.zone_id || '*' });
    res.json(await q);
  }));

  // ---------- Climate ----------
  r.get('/climate/current/:zoneId', auth, zoneGuard, wrap(async (req, res) => {
    const c = await zoneClimate(db, req.zone.id, await ctx.getZoneSettings(req.zone.id));
    res.json({ zone_id: c.zone_id, temperature: c.temperature, humidity: c.humidity, quality: c.quality, trend_per_hour: c.trend_per_hour, as_of: c.as_of });
  }));
  r.get('/climate/history/:zoneId', auth, zoneGuard, wrap(async (req, res) => {
    const hours = Math.min(Number(req.query.hours) || 6, 72);
    const rows = await db('sensor_readings').where({ zone_id: req.zone.id, data_quality: 'good' }).andWhere('recorded_at', '>=', toDbDate(nowMs() - hours * 3600000)).orderBy('recorded_at', 'asc');
    const buckets = new Map();
    for (const x of rows) { const k = Math.floor(Date.parse(x.recorded_at) / 300000); const b = buckets.get(k) || { t: 0, h: 0, n: 0 }; b.t += x.temperature; b.h += x.humidity; b.n++; buckets.set(k, b); }
    res.json([...buckets.entries()].map(([k, b]) => ({ at: toDbDate(k * 300000), temperature: +(b.t / b.n).toFixed(2), humidity: +(b.h / b.n).toFixed(2) })));
  }));
  r.get('/climate/recommendation/:zoneId', auth, zoneGuard, wrap(async (req, res) => {
    const a = await db('climate_analysis').where({ zone_id: req.zone.id }).orderBy('id', 'desc').first();
    if (!a) return res.json(null);
    const d = parseJson(a.details) || {};
    const staff = ['admin', 'ac_operator'].includes(req.user.role);
    res.json({ ...a, details: staff ? d : { blocked: d.blocked } });
  }));
  r.post('/climate/analyze/:zoneId', ...operatorOrAdmin, zoneGuard, wrap(async (req, res) => {
    const out = await analyzeZone(ctx, req.zone.id);
    res.json({ analysis: out.analysis, proposal: out.proposal, blocked: out.blocked });
  }));

  // ---------- Proposals ----------
  const publicProposal = (p, staff) => ({
    id: p.id, zone_id: p.zone_id, status: p.status, version: p.version, current_setpoint: p.current_setpoint, recommended_setpoint: p.recommended_setpoint,
    reason: p.reason, confidence: p.confidence, assigned_user_id: staff ? p.assigned_user_id : undefined, expires_at: p.turn_expires_at || p.expires_at,
    snoozed_until: p.snoozed_until, created_at: p.created_at, status_note: staff ? p.status_note : undefined,
  });
  r.get('/proposals', auth, wrap(async (req, res) => {
    const q = db('adjustment_proposals').orderBy('created_at', 'desc').limit(100);
    if (req.query.status) q.whereIn('status', String(req.query.status).split(','));
    if (req.user.role === 'admin') { if (req.query.zone_id) q.where({ zone_id: req.query.zone_id }); }
    else if (req.user.role === 'ac_operator') q.whereIn('zone_id', db('zone_operators').where({ user_id: req.user.id, is_active: true }).select('zone_id'));
    else q.where({ zone_id: req.user.zone_id });
    res.json((await q).map((p) => publicProposal(p, req.user.role !== 'employee')));
  }));
  r.get('/proposals/:id', auth, wrap(async (req, res) => {
    const p = await ctx.proposals.get(req.params.id);
    if (!p || !(await canViewZone(ctx, req.user, p.zone_id))) throw new HttpError(404, 'not_found');
    const staff = req.user.role !== 'employee';
    const out = publicProposal(p, staff);
    if (staff) {
      out.confirmations = await db('adjustment_confirmations').where({ proposal_id: p.id });
      out.commands = await db('ac_commands').where({ proposal_id: p.id });
      out.evaluation = await db('adjustment_evaluations').where({ proposal_id: p.id }).first();
    }
    res.json(out);
  }));
  const decide = (fn) => wrap(async (req, res) => res.json(publicProposal(await fn(req), true)));
  r.post('/proposals/:id/accept', auth, decide((req) => ctx.proposals.accept(req.user, req.params.id, req.body && req.body.version)));
  r.post('/proposals/:id/reject', auth, decide((req) => ctx.proposals.reject(req.user, req.params.id, req.body && req.body.reason)));
  r.post('/proposals/:id/snooze', auth, decide((req) => ctx.proposals.snooze(req.user, req.params.id)));
  r.post('/proposals/:id/cancel', ...admin, decide((req) => ctx.proposals.cancel(req.user, req.params.id, req.body && req.body.reason)));

  // ---------- Push & notifications ----------
  r.get('/push/public-key', auth, (_req, res) => res.json({ publicKey: config.push.publicKey || null }));
  r.post('/push/subscribe', auth, wrap(async (req, res) => {
    const sub = req.body && req.body.subscription;
    if (!sub || !sub.endpoint || !sub.keys) throw new HttpError(400, 'invalid_subscription');
    const row = { user_id: req.user.id, endpoint: sub.endpoint, subscription_data: JSON.stringify(sub), browser_info: String(req.headers['user-agent'] || '').slice(0, 250), updated_at: nowIso() };
    const ex = await db('push_subscriptions').where({ endpoint: sub.endpoint }).first();
    if (ex) await db('push_subscriptions').where({ id: ex.id }).update(row); else await db('push_subscriptions').insert({ ...row, created_at: nowIso() });
    res.status(201).json({ ok: true });
  }));
  r.delete('/push/unsubscribe', auth, wrap(async (req, res) => {
    await db('push_subscriptions').where({ user_id: req.user.id, endpoint: req.body && req.body.endpoint }).del();
    res.json({ ok: true });
  }));
  r.get('/notifications', auth, wrap(async (req, res) => res.json(await db('notifications').where({ user_id: req.user.id, channel: 'socket' }).orderBy('id', 'desc').limit(50))));
  r.post('/notifications/:id/read', auth, wrap(async (req, res) => { await db('notifications').where({ id: req.params.id, user_id: req.user.id }).update({ read_at: nowIso() }); res.json({ ok: true }); }));

  // ---------- Air conditioner ----------
  const acGuard = wrap(async (req, _res, next) => {
    const d = await db('ac_devices').where({ id: req.params.id }).first();
    if (!d) throw new HttpError(404, 'not_found');
    if (!(await canViewZone(ctx, req.user, d.zone_id))) throw new HttpError(403, 'forbidden');
    req.ac = d; next();
  });
  r.get('/ac/:id/status', auth, acGuard, (req, res) => res.json({ id: req.ac.id, zone_id: req.ac.zone_id, status: req.ac.status, setpoint: req.ac.current_setpoint, last_seen_at: req.ac.last_seen_at, supports_feedback: Boolean(req.ac.supports_feedback) }));
  // Direct control: AC operator of that zone / admin only, inside admin limits, audited, pauses AI proposals.
  // It never bypasses accept/reject for AI proposals.
  r.post('/ac/:id/manual-control', ...operatorOrAdmin, acGuard, wrap(async (req, res) => {
    const d = req.ac; const s = await ctx.getZoneSettings(d.zone_id);
    if (req.user.role === 'ac_operator' && !(await ctx.proposals.operatorsFor(d.zone_id)).some((o) => o.id === req.user.id)) throw new HttpError(403, 'forbidden');
    const t = Number(req.body && req.body.temperature);
    if (!Number.isFinite(t) || t < s.min_setpoint || t > s.max_setpoint) throw new HttpError(400, 'out_of_limits', `Setpoint phải trong ${s.min_setpoint}-${s.max_setpoint}°C`);
    if (await db('ac_commands').where({ ac_device_id: d.id }).whereIn('status', ['PENDING', 'SENT']).first()) throw new HttpError(409, 'command_in_progress');
    const cmdId = uid('cmd');
    await db('ac_commands').insert({ id: cmdId, ac_device_id: d.id, status: 'PENDING', requested_by: req.user.id, command_payload: JSON.stringify({ temperature: t, manual: true }) });
    try {
      const sent = await ctx.ac.send(d, s.zone, { command_id: cmdId, temperature: t, requested_by: req.user.id, proposal_id: null });
      const waits = d.supports_feedback || sent.awaitAck; // IR bridge: wait for its ack
      await db('ac_commands').where({ id: cmdId }).update({ status: waits ? 'SENT' : 'SENT_UNVERIFIED', sent_at: nowIso(), attempts: 1, command_payload: JSON.stringify({ ...sent.payload, manual: true }) });
      if (!waits) await db('ac_devices').where({ id: d.id }).update({ current_setpoint: t });
    } catch (e) {
      await db('ac_commands').where({ id: cmdId }).update({ status: 'FAILED', error_message: e.message });
      throw new HttpError(502, 'ac_send_failed', e.message);
    }
    await ctx.setManualOverride(d.zone_id, req.user.id, 'operator_manual_control');
    await ctx.audit({ userId: req.user.id, action: 'ac.manual_control', objectType: 'ac', objectId: d.id, details: { temperature: t, command_id: cmdId } });
    res.status(202).json({ command_id: cmdId });
  }));

  r.use('/admin', buildAdminRouter(ctx, { auth, admin }));
  return r;
}
module.exports = { buildRouter };
