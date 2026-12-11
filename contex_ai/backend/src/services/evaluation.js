'use strict';
const { nowMs, nowIso, toDbDate } = require('../lib/time');
const { zoneClimate } = require('./aggregation');
const { zoneConsensus } = require('./feedback');

const snapshot = (climate, votes) => ({
  room_temperature: climate.temperature, humidity: climate.humidity, hot_ratio: votes.hot_ratio, cold_ratio: votes.cold_ratio,
  comfortable_ratio: votes.comfortable_ratio, participant_count: votes.participant_count,
});

// info.md §8C: compare comfort before/after a completed adjustment.
async function evaluatePending(ctx, now = nowMs(), delayMin = 15) {
  const { db } = ctx;
  const done = await db('adjustment_proposals').whereIn('status', ['COMPLETED', 'COMPLETED_UNVERIFIED'])
    .andWhere('updated_at', '<=', toDbDate(now - delayMin * 60000));
  const out = [];
  for (const p of done) {
    if (await db('adjustment_evaluations').where({ proposal_id: p.id }).first()) continue;
    const settings = await ctx.getZoneSettings(p.zone_id);
    const before = p.analysis_id ? await db('climate_analysis').where({ id: p.analysis_id }).first() : null;
    const climate = await zoneClimate(db, p.zone_id, settings, now);
    // only feedback given after the adjustment counts as "after"
    const votes = await zoneConsensus(db, p.zone_id, { ...settings, feedback_window_min: Math.max(5, delayMin), min_participants: 1, min_participation_ratio: 0 }, now);
    const b = before ? {
      room_temperature: before.temperature, humidity: before.humidity, hot_ratio: before.hot_ratio, cold_ratio: before.cold_ratio,
      comfortable_ratio: before.comfortable_ratio, participant_count: before.participant_count,
    } : { room_temperature: p.room_temperature_at_creation, humidity: null, hot_ratio: 0, cold_ratio: 0, comfortable_ratio: 0, participant_count: 0 };
    const a = snapshot(climate, votes);
    const r = await ctx.ai.evaluate({ zone_id: p.zone_id, before: b, after: a, setpoint_before: p.current_setpoint, setpoint_after: p.recommended_setpoint });
    await db('adjustment_evaluations').insert({
      proposal_id: p.id, zone_id: p.zone_id, before_json: JSON.stringify(b), after_json: JSON.stringify(a),
      improved: r.improved === null || r.improved === undefined ? null : r.improved, comfort_delta: r.comfort_delta, verdict: r.verdict, created_at: nowIso(),
    });
    await ctx.audit({ action: 'proposal.evaluated', objectType: 'proposal', objectId: p.id, details: r });
    out.push({ proposal_id: p.id, ...r });
  }
  return out;
}
module.exports = { evaluatePending };
