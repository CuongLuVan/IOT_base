'use strict';
const { nowMs, toDbDate, nowIso, localParts } = require('../lib/time');
const { zoneClimate } = require('./aggregation');
const { zoneConsensus } = require('./feedback');
const weather = require('./weather');
const { clampSetpoint } = require('./ruleEngine');

// Runs the whole decision pipeline for one zone (info.md §6-§9). Records the analysis always;
// creates a proposal only if every guard passes. Returns {analysis, proposal, blocked}.
async function analyzeZone(ctx, zoneId, now = nowMs()) {
  const { db } = ctx;
  const settings = await ctx.getZoneSettings(zoneId);
  if (!settings) return null;
  const zone = settings.zone;
  const climate = await zoneClimate(db, zoneId, settings, now);
  const votes = await zoneConsensus(db, zoneId, settings, now);
  const device = await db('ac_devices').where({ zone_id: zoneId }).orderBy('id').first();
  const office = await db('offices').where({ id: zone.office_id }).first();
  const wx = await weather.latest(db, zone.office_id);
  const lp = localParts(now, settings.timezone);

  const blocked = [];
  if (climate.quality !== 'good') blocked.push(`sensor_${climate.quality}`);
  if (votes.consensus === 'insufficient') blocked.push('not_enough_feedback');
  else if (votes.consensus === 'split' || votes.consensus === 'comfortable') blocked.push(`consensus_${votes.consensus}`);
  if (!device) blocked.push('no_ac_device');
  else if (device.current_setpoint === null || device.current_setpoint === undefined) blocked.push('unknown_setpoint');
  if (settings.control_locked) blocked.push('control_locked');
  if (settings.override_until && Date.parse(settings.override_until) > now) blocked.push('manual_override');

  let rec = null;
  if (device && device.current_setpoint !== null && climate.quality === 'good') {
    rec = await ctx.ai.predict({
      zone_id: zoneId, current_room_temperature: climate.temperature, current_humidity: climate.humidity,
      current_setpoint: device.current_setpoint, min_setpoint: settings.min_setpoint, max_setpoint: settings.max_setpoint,
      max_step: settings.max_step, hot_ratio: votes.hot_ratio, cold_ratio: votes.cold_ratio, comfortable_ratio: votes.comfortable_ratio,
      participant_count: votes.participant_count, avg_intensity: votes.avg_intensity, trend_per_hour: climate.trend_per_hour,
      outdoor_temperature: wx ? wx.outdoor_temperature : null, target_humidity: settings.target_humidity,
      hour_local: lp.hour, month: lp.month, data_quality: climate.quality,
    });
    // The backend, not the AI, owns the safety limits.
    rec.recommended_setpoint = clampSetpoint(rec.recommended_setpoint, { current_setpoint: device.current_setpoint, ...settings });
    if (Math.abs(rec.recommended_setpoint - device.current_setpoint) < settings.min_setpoint_diff) blocked.push('change_too_small');
    // direction must agree with the majority, otherwise the model is not trusted
    const hotDir = votes.consensus === 'hot' && rec.recommended_setpoint > device.current_setpoint;
    const coldDir = votes.consensus === 'cold' && rec.recommended_setpoint < device.current_setpoint;
    if (hotDir || coldDir) blocked.push('direction_conflict');
  }

  if (device) { // cooldown after last adjustment
    const last = await db('ac_commands').where({ ac_device_id: device.id }).whereIn('status', ['SENT', 'COMPLETED', 'SENT_UNVERIFIED', 'PENDING'])
      .orderBy('sent_at', 'desc').first();
    if (last && last.sent_at && now - Date.parse(last.sent_at) < settings.min_adjustment_interval * 1000) blocked.push('cooldown');
  }
  if (await ctx.proposals.hasActive(zoneId)) blocked.push('proposal_in_progress');

  const confidence = rec ? Math.round(Math.min(rec.confidence, votes.confidence || rec.confidence) * 100) / 100 : 0;
  const [analysisId] = await db('climate_analysis').insert({
    zone_id: zoneId, temperature: climate.temperature, humidity: climate.humidity,
    hot_ratio: votes.hot_ratio, cold_ratio: votes.cold_ratio, comfortable_ratio: votes.comfortable_ratio,
    participant_count: votes.participant_count, participation_ratio: votes.participation_ratio, avg_intensity: votes.avg_intensity,
    confidence, current_setpoint: device ? device.current_setpoint : null, recommended_setpoint: rec ? rec.recommended_setpoint : null,
    consensus: votes.consensus, data_quality: climate.quality, reason: rec ? rec.reason : null, source: rec ? rec.source : null,
    details: JSON.stringify({ blocked, minority_ratio: votes.minority_ratio, trend_per_hour: climate.trend_per_hour, outliers: climate.outliers, weather: wx ? { t: wx.outdoor_temperature, h: wx.outdoor_humidity } : null }),
    created_at: toDbDate(now),
  });
  const analysis = await db('climate_analysis').where({ id: analysisId }).first();

  // Anything blocking auto-proposals also invalidates what is still waiting for a human.
  if (blocked.some((b) => ['control_locked', 'manual_override', 'sensor_stale', 'sensor_degraded', 'sensor_none'].includes(b))) {
    await ctx.proposals.cancelOpenForZone(zoneId, `analysis:${blocked.join(',')}`);
  }
  if (blocked.length || !rec || rec.suggested_action === 'keep') return { analysis, proposal: null, blocked };
  const proposal = await ctx.proposals.create({ zone, settings, analysisId, rec: { ...rec, confidence }, climate, device });
  return { analysis, proposal, blocked: proposal ? [] : ['proposal_in_progress'] };
}

async function analyzeAll(ctx, now) {
  const zones = await ctx.db('zones');
  const results = [];
  for (const z of zones) {
    try { results.push({ zone_id: z.id, ...(await analyzeZone(ctx, z.id, now)) }); } catch (e) { ctx.log.error(`analysis ${z.id}: ${e.stack || e.message}`); }
  }
  return results;
}
module.exports = { analyzeZone, analyzeAll };
