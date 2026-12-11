'use strict';
const express = require('express');
const config = require('../config');
const { HttpError } = require('../middleware/auth');
const { updateZoneSettings } = require('../services/settings');
const { nowIso } = require('../lib/time');

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// Admin-only: zones, settings, sensors/AC registration (business data only: broker
// certificates, ACL and HMAC keys are provisioned separately), AI model approval, audit.
function buildAdminRouter(ctx, { admin }) {
  const r = express.Router();
  const { db } = ctx;
  r.use(...admin);

  r.get('/overview', wrap(async (_req, res) => {
    const sensors = await db('sensors').select('status');
    res.json({
      mqtt: { connected: ctx.mqtt ? ctx.mqtt.connected() : false, enabled: config.mqtt.enabled },
      ai: await ctx.ai.health(), push: { enabled: ctx.notifier.pushEnabled },
      zones: (await db('zones')).length,
      sensors: sensors.reduce((a, s) => ((a[s.status] = (a[s.status] || 0) + 1), a), {}),
    });
  }));

  r.get('/zones', wrap(async (_req, res) => res.json(await db('zones'))));
  r.post('/zones', wrap(async (req, res) => {
    const b = req.body || {};
    if (!b.id || !b.name || !b.office_id) throw new HttpError(400, 'invalid_input');
    if (Number(b.min_setpoint ?? 24) >= Number(b.max_setpoint ?? 28)) throw new HttpError(400, 'invalid_limits');
    if (!(await db('offices').where({ id: b.office_id }).first())) await db('offices').insert({ id: b.office_id, name: b.office_id, created_at: nowIso() });
    await db('zones').insert({
      id: b.id, office_id: b.office_id, name: b.name, timezone: b.timezone || 'Asia/Ho_Chi_Minh', min_setpoint: b.min_setpoint ?? 24,
      max_setpoint: b.max_setpoint ?? 28, target_humidity: b.target_humidity ?? 55, min_adjustment_interval: b.min_adjustment_interval ?? 1800,
      headcount: b.headcount ?? 0, is_meeting_room: Boolean(b.is_meeting_room), created_at: nowIso(),
    });
    await ctx.audit({ userId: req.user.id, action: 'zone.created', objectType: 'zone', objectId: b.id });
    res.status(201).json(await db('zones').where({ id: b.id }).first());
  }));
  r.put('/zones/:id', wrap(async (req, res) => {
    const patch = {};
    for (const k of ['name', 'timezone', 'min_setpoint', 'max_setpoint', 'target_humidity', 'min_adjustment_interval', 'headcount', 'is_meeting_room']) if (req.body[k] !== undefined) patch[k] = req.body[k];
    const z = await db('zones').where({ id: req.params.id }).first();
    if (!z) throw new HttpError(404, 'not_found');
    if (Number(patch.min_setpoint ?? z.min_setpoint) >= Number(patch.max_setpoint ?? z.max_setpoint)) throw new HttpError(400, 'invalid_limits');
    await db('zones').where({ id: z.id }).update(patch);
    await ctx.audit({ userId: req.user.id, action: 'zone.updated', objectType: 'zone', objectId: z.id, details: patch });
    res.json(await db('zones').where({ id: z.id }).first());
  }));
  r.get('/zones/:id/settings', wrap(async (req, res) => {
    const s = await ctx.getZoneSettings(req.params.id);
    if (!s) throw new HttpError(404, 'not_found');
    const { zone, ...rest } = s; res.json(rest);
  }));
  r.put('/zones/:id/settings', wrap(async (req, res) => {
    const b = req.body || {};
    const ranges = [['max_step', 0.5, 5], ['min_participants', 1, 1000], ['consensus_threshold', 0.5, 1], ['min_participation_ratio', 0, 1], ['proposal_ttl_sec', 30, 86400]];
    for (const [k, lo, hi] of ranges) if (b[k] !== undefined && !(Number(b[k]) >= lo && Number(b[k]) <= hi)) throw new HttpError(400, 'invalid_setting', `${k} ngoài khoảng ${lo}-${hi}`);
    await updateZoneSettings(db, req.params.id, b, req.user.id, nowIso());
    await ctx.audit({ userId: req.user.id, action: 'zone.settings_updated', objectType: 'zone', objectId: req.params.id, details: b });
    const { zone, ...rest } = await ctx.getZoneSettings(req.params.id); res.json(rest);
  }));
  r.put('/zones/:id/zone-operators', wrap(async (req, res) => {
    const list = Array.isArray(req.body.operators) ? req.body.operators : [];
    for (const o of list) {
      const u = await db('users').where({ id: o.user_id }).first();
      if (!u || u.role !== 'ac_operator') throw new HttpError(400, 'not_operator', `${o.user_id} không phải ac_operator`);
    }
    await db.transaction(async (trx) => {
      await trx('zone_operators').where({ zone_id: req.params.id }).del();
      for (const [i, o] of list.entries()) await trx('zone_operators').insert({ zone_id: req.params.id, user_id: o.user_id, priority: o.priority ?? i + 1, is_active: true });
    });
    await ctx.audit({ userId: req.user.id, action: 'zone.operators_set', objectType: 'zone', objectId: req.params.id, details: list });
    res.json({ ok: true });
  }));

  r.get('/sensors', wrap(async (_req, res) => res.json(await db('sensors'))));
  r.post('/sensors', wrap(async (req, res) => {
    const b = req.body || {};
    if (!b.device_id || !b.zone_id) throw new HttpError(400, 'invalid_input');
    if (!(await db('zones').where({ id: b.zone_id }).first())) throw new HttpError(404, 'zone_not_found');
    const id = b.id || `sensor_${b.device_id}`;
    await db('sensors').insert({ id, zone_id: b.zone_id, device_id: b.device_id, mqtt_topic: b.mqtt_topic || null, location_label: b.location_label || null, weight: b.weight ?? 1, calibration_offset: b.calibration_offset ?? 0, humidity_offset: b.humidity_offset ?? 0, status: 'unknown' });
    await ctx.audit({ userId: req.user.id, action: 'sensor.created', objectType: 'sensor', objectId: id });
    res.status(201).json(await db('sensors').where({ id }).first());
  }));
  r.put('/sensors/:id', wrap(async (req, res) => {
    const patch = {};
    for (const k of ['zone_id', 'location_label', 'weight', 'calibration_offset', 'humidity_offset', 'mqtt_topic']) if (req.body[k] !== undefined) patch[k] = req.body[k];
    await db('sensors').where({ id: req.params.id }).update(patch);
    await ctx.audit({ userId: req.user.id, action: 'sensor.updated', objectType: 'sensor', objectId: req.params.id, details: patch });
    res.json(await db('sensors').where({ id: req.params.id }).first());
  }));

  r.get('/ac-devices', wrap(async (_req, res) => res.json(await db('ac_devices'))));
  r.post('/ac-devices', wrap(async (req, res) => {
    const b = req.body || {};
    if (!b.device_id || !b.zone_id) throw new HttpError(400, 'invalid_input');
    const type = b.integration_type || 'mqtt';
    const id = b.id || `ac_${b.device_id}`;
    await db('ac_devices').insert({ id, zone_id: b.zone_id, device_id: b.device_id, integration_type: type, supports_feedback: b.supports_feedback ?? type === 'mqtt', current_setpoint: b.current_setpoint ?? null, status: 'unknown', mqtt_topic: b.mqtt_topic || null });
    await ctx.audit({ userId: req.user.id, action: 'ac.created', objectType: 'ac', objectId: id });
    res.status(201).json(await db('ac_devices').where({ id }).first());
  }));
  r.put('/ac-devices/:id', wrap(async (req, res) => {
    const patch = {};
    for (const k of ['current_setpoint', 'supports_feedback', 'integration_type', 'mqtt_topic']) if (req.body[k] !== undefined) patch[k] = req.body[k];
    await db('ac_devices').where({ id: req.params.id }).update(patch);
    await ctx.audit({ userId: req.user.id, action: 'ac.updated', objectType: 'ac', objectId: req.params.id, details: patch });
    res.json(await db('ac_devices').where({ id: req.params.id }).first());
  }));

  // AI models never change on their own: a new model is "draft" until an admin approves it.
  r.get('/ai-models', wrap(async (_req, res) => res.json(await db('ai_models').orderBy('id', 'desc'))));
  r.post('/ai-models', wrap(async (req, res) => {
    const [id] = await db('ai_models').insert({ name: req.body.name, version: req.body.version, status: 'draft', metrics: JSON.stringify(req.body.metrics || {}), created_at: nowIso() });
    res.status(201).json({ id });
  }));
  r.post('/ai-models/:id/approve', wrap(async (req, res) => {
    const m = await db('ai_models').where({ id: req.params.id }).first();
    if (!m) throw new HttpError(404, 'not_found');
    await db.transaction(async (trx) => {
      await trx('ai_models').where({ name: m.name, status: 'active' }).update({ status: 'retired' });
      await trx('ai_models').where({ id: m.id }).update({ status: 'active', approved_by: req.user.id, approved_at: nowIso() });
    });
    await ctx.audit({ userId: req.user.id, action: 'ai_model.approved', objectType: 'ai_model', objectId: String(m.id) });
    res.json({ ok: true });
  }));
  r.post('/ai-models/:id/rollback', wrap(async (req, res) => {
    const m = await db('ai_models').where({ id: req.params.id, status: 'active' }).first();
    if (!m) throw new HttpError(404, 'not_found');
    const prev = await db('ai_models').where({ name: m.name, status: 'retired' }).orderBy('approved_at', 'desc').first();
    await db.transaction(async (trx) => {
      await trx('ai_models').where({ id: m.id }).update({ status: 'retired' });
      if (prev) await trx('ai_models').where({ id: prev.id }).update({ status: 'active' });
    });
    await ctx.audit({ userId: req.user.id, action: 'ai_model.rolled_back', objectType: 'ai_model', objectId: String(m.id) });
    res.json({ ok: true, restored: prev ? prev.id : null });
  }));

  r.get('/audit-logs', wrap(async (req, res) => {
    const q = db('audit_logs').orderBy('id', 'desc').limit(Math.min(Number(req.query.limit) || 100, 500));
    if (req.query.object_type) q.where({ object_type: req.query.object_type });
    if (req.query.object_id) q.where({ object_id: req.query.object_id });
    res.json(await q);
  }));
  r.get('/analysis/:zoneId', wrap(async (req, res) => res.json(await db('climate_analysis').where({ zone_id: req.params.zoneId }).orderBy('id', 'desc').limit(50))));
  return r;
}
module.exports = { buildAdminRouter };
