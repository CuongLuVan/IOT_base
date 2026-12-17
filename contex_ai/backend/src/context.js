'use strict';
const { EventEmitter } = require('events');
const config = require('./config');
const { audit } = require('./services/audit');
const settings = require('./services/settings');
const ai = require('./services/aiClient');
const { createNotifier } = require('./services/notify');
const { createAcAdapter } = require('./services/acAdapter');
const { createAcStatusService } = require('./services/acStatus');
const { createProposalService } = require('./services/proposals');
const { createIrBridge } = require('./services/irBridge');
const { handleSensorMessage } = require('./services/ingest');
const { nowIso, toDbDate, nowMs } = require('./lib/time');

const consoleLog = {
  info: (m) => console.log(`[info] ${m}`), warn: (m) => console.warn(`[warn] ${m}`), error: (m) => console.error(`[error] ${m}`),
};

// Application context shared by routes, MQTT handlers and jobs (dependency injection keeps tests simple).
function createContext({ db, log = consoleLog, overrides = {} }) {
  const ctx = { db, config, log, bus: new EventEmitter(), ai, io: null, mqtt: null, bridges: {}, ...overrides };
  ctx.audit = (e) => audit(db, e).catch((err) => log.error(`audit failed: ${err.message}`));
  ctx.getZoneSettings = (zoneId) => settings.getZoneSettings(db, zoneId);
  ctx.notifier = createNotifier(ctx);
  ctx.ac = createAcAdapter(ctx);
  ctx.proposals = createProposalService(ctx);
  ctx.acStatus = createAcStatusService(ctx);
  if (!ctx.bridges.ir) ctx.bridges.ir = createIrBridge(ctx);

  // Manual change on the AC / by an operator: pause automatic proposals and drop pending ones.
  ctx.setManualOverride = async (zoneId, userId, reason) => {
    const s = await ctx.getZoneSettings(zoneId);
    const until = toDbDate(nowMs() + s.manual_override_pause_min * 60000);
    const exists = await db('zone_settings').where({ zone_id: zoneId }).first();
    if (exists) await db('zone_settings').where({ zone_id: zoneId }).update({ override_until: until, updated_at: nowIso() });
    else await db('zone_settings').insert({ zone_id: zoneId, override_until: until, updated_at: nowIso() });
    const n = await ctx.proposals.cancelOpenForZone(zoneId, `manual_override:${reason || ''}`);
    await ctx.audit({ userId, action: 'zone.manual_override', objectType: 'zone', objectId: zoneId, details: { until, reason, cancelled: n } });
    return until;
  };

  // Route an MQTT message to the right handler.
  ctx.dispatchMessage = async (topic, payload) => {
    if (/^office\/[^/]+\/zone\/[^/]+\/ac\/[^/]+\/status$/.test(topic)) {
      let data; try { data = JSON.parse(payload.toString('utf8')); } catch (_) { return { accepted: false, reason: 'invalid_json' }; }
      const parts = topic.split('/');
      const device = await db('ac_devices').where({ device_id: parts[5], zone_id: parts[3] }).first();
      if (!device) return { accepted: false, reason: 'unknown_ac' };
      return ctx.acStatus.handle({ ...data, ac_id: parts[5] }, device);
    }
    // IR bridge ack {"rc":16,...} arrives on the bridge device's own pub_c topic.
    const m = /^pub_c\/([^/]+)$/.exec(topic);
    if (m && ctx.bridges.ir && ctx.bridges.ir.handleAck) {
      let data = null; try { data = JSON.parse(payload.toString('utf8')); } catch (_) { /* handled by ingest */ }
      if (data && Number(data.rc) === 16 && data.se === undefined) return ctx.bridges.ir.handleAck(m[1], data);
    }
    return handleSensorMessage(ctx, topic, payload);
  };

  // a new reading may invalidate waiting proposals
  ctx.bus.on('reading', ({ zone_id }) => { ctx.proposals.reevaluateZone(zone_id).catch(() => {}); });
  return ctx;
}
module.exports = { createContext };
