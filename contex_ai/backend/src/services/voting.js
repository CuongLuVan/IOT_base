'use strict';
const { localParts, daypart } = require('../lib/time');

const sign = (f) => (f === 'hot' ? 1 : f === 'cold' ? -1 : 0);

// Pure. feedbacks = active votes [{user_id, feeling, intensity, created_at}] (one per user).
// Time-weighted (exponential, half-life = window/3); not a plain average.
function computeConsensus(feedbacks, { now, windowMin, headcount, minParticipants, minParticipationRatio, consensusThreshold }) {
  const windowMs = windowMin * 60000;
  const half = windowMs / 3;
  const inWin = feedbacks.filter((f) => now - Date.parse(f.created_at) <= windowMs);
  const total = { hot: 0, cold: 0, comfortable: 0 };
  const counts = { hot: 0, cold: 0, comfortable: 0 };
  const level = { very_cold: 0, cold: 0, comfortable: 0, hot: 0, very_hot: 0 };
  let wsum = 0; let signed = 0;
  for (const f of inWin) {
    const age = Math.max(0, now - Date.parse(f.created_at));
    const w = Math.pow(0.5, age / half);
    total[f.feeling] += w; counts[f.feeling] += 1; wsum += w;
    signed += w * sign(f.feeling) * Math.max(1, f.intensity || 1);
    const key = f.feeling === 'comfortable' ? 'comfortable' : (f.intensity >= 2 ? `very_${f.feeling}` : f.feeling);
    level[key] += 1;
  }
  const n = inWin.length;
  const ratio = (k) => (wsum ? total[k] / wsum : 0);
  const out = {
    participant_count: n, headcount, window_min: windowMin,
    participation_ratio: headcount > 0 ? Math.round((n / headcount) * 1000) / 1000 : 0,
    hot_ratio: round3(ratio('hot')), cold_ratio: round3(ratio('cold')), comfortable_ratio: round3(ratio('comfortable')),
    counts, levels: level,
    avg_intensity: wsum ? round3(signed / wsum) : 0, // signed: >0 hot, <0 cold
    consensus: 'insufficient', majority: null, minority_ratio: 0, confidence: 0,
  };
  const enough = n >= minParticipants && (headcount <= 0 || n / headcount >= minParticipationRatio);
  if (!enough) { out.reason = 'not_enough_participants'; return out; }
  const sorted = ['hot', 'cold', 'comfortable'].map((k) => [k, out[`${k}_ratio`]]).sort((a, b) => b[1] - a[1]);
  const [top, topRatio] = sorted[0];
  out.majority = top;
  out.minority_ratio = round3(1 - topRatio);
  out.consensus = topRatio >= consensusThreshold ? top : 'split';
  // confidence grows with agreement and sample size (saturating).
  const sample = 1 - Math.exp(-n / 6);
  out.confidence = round3(Math.min(1, topRatio * (0.5 + 0.5 * sample)));
  return out;
}
const round3 = (x) => Math.round(x * 1000) / 1000;

// Morning/noon/afternoon breakdown over a longer history (trend by time of day).
function daypartBreakdown(feedbacks, timezone) {
  const acc = { morning: { hot: 0, cold: 0, comfortable: 0 }, noon: { hot: 0, cold: 0, comfortable: 0 }, afternoon: { hot: 0, cold: 0, comfortable: 0 } };
  for (const f of feedbacks) acc[daypart(localParts(Date.parse(f.created_at), timezone).hour)][f.feeling] += 1;
  return acc;
}

module.exports = { computeConsensus, daypartBreakdown };
