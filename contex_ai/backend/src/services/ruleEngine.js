'use strict';
// Deterministic fallback used when the Python AI service is down (info.md §18) and as the
// authoritative safety clamp for every recommendation (§9). No LLM involved.

const strip = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/đ/g, 'd');
const HOT = ['nong', 'oi', 'bi', 'hot', 'warm', 'stuffy', 'ngot'];
const COLD = ['lanh', 'ret', 'cold', 'chilly', 'freezing'];
const OK = ['on', 'thoai mai', 'vua', 'comfortable', 'fine', 'tot'];
const NEG = ['khong', 'chua', 'not', "n't"];

function classifyFeedback({ comment, feeling, intensity }) {
  const t = strip(comment);
  const has = (list) => list.some((w) => new RegExp(`(^|[^a-z])${w}([^a-z]|$)`).test(t));
  let label = null;
  if (t) {
    const neg = NEG.some((w) => t.includes(w));
    const h = has(HOT); const c = has(COLD);
    if (h && !c) label = neg ? 'comfortable' : 'hot';
    else if (c && !h) label = neg ? 'comfortable' : 'cold';
    else if (has(OK) && !h && !c) label = 'comfortable';
  }
  const chosen = feeling || label || 'comfortable';
  const conflict = Boolean(label && feeling && label !== feeling);
  return {
    classification: chosen,
    intensity: chosen === 'comfortable' ? 0 : Math.min(2, Math.max(1, intensity || 1)),
    confidence: conflict ? 0.4 : label ? 0.85 : feeling ? 0.8 : 0.3,
    normalized_comment: String(comment || '').trim().replace(/\s+/g, ' '),
    conflict, source: 'rules',
  };
}

// Setpoint recommendation. Always clamped to [min,max] and |Δ| <= max_step, integer.
function recommend(i) {
  const keep = (reason, conf = 0.3) => ({
    zone_id: i.zone_id, current_setpoint: i.current_setpoint, recommended_setpoint: i.current_setpoint,
    current_room_temperature: i.current_room_temperature, current_humidity: i.current_humidity,
    reason, confidence: conf, suggested_action: 'keep', data_quality: i.data_quality, source: 'rules',
  });
  if (i.data_quality !== 'good') return keep('Dữ liệu cảm biến chưa đủ tin cậy nên chưa đề xuất.');
  const dir = i.hot_ratio > i.cold_ratio ? 1 : i.cold_ratio > i.hot_ratio ? -1 : 0;
  if (!dir) return keep('Mọi người đang thấy khá thoải mái.', 0.5);
  const strength = Math.abs(i.avg_intensity || 0); // 0..2
  let step = strength >= 1.5 ? 2 : 1;
  if (i.trend_per_hour * dir > 1.5) step += 0; // already moving that way; keep conservative
  if (i.current_humidity !== null && i.current_humidity > (i.target_humidity || 60) + 15 && dir === 1) step = Math.max(step, 1);
  step = Math.min(step, i.max_step);
  let rec = i.current_setpoint - dir * step; // hot -> lower setpoint
  rec = Math.round(Math.min(i.max_setpoint, Math.max(i.min_setpoint, rec)));
  const action = rec < i.current_setpoint ? 'decrease_room_temperature' : rec > i.current_setpoint ? 'increase_room_temperature' : 'keep';
  const who = dir === 1 ? 'nóng' : 'lạnh';
  return {
    zone_id: i.zone_id, current_setpoint: i.current_setpoint, recommended_setpoint: rec,
    current_room_temperature: i.current_room_temperature, current_humidity: i.current_humidity,
    reason: action === 'keep' ? `Nhiều người thấy ${who} nhưng setpoint đã ở giới hạn cho phép.` : `Phần lớn nhân viên cảm thấy ${who}.`,
    confidence: Math.min(0.95, 0.5 + 0.4 * Math.max(i.hot_ratio, i.cold_ratio)),
    suggested_action: action, data_quality: i.data_quality, source: 'rules',
  };
}

// Hard safety clamp applied to ANY recommendation (AI or rules) by the backend.
function clampSetpoint(rec, { current_setpoint, min_setpoint, max_setpoint, max_step }) {
  let v = Number(rec);
  if (!Number.isFinite(v)) return current_setpoint;
  v = Math.min(current_setpoint + max_step, Math.max(current_setpoint - max_step, v));
  v = Math.min(max_setpoint, Math.max(min_setpoint, v));
  return Math.round(v);
}

function evaluate({ before, after, setpoint_before, setpoint_after }) {
  const score = (s) => (s.comfortable_ratio || 0) - 0.5 * ((s.hot_ratio || 0) + (s.cold_ratio || 0)) + 0.5 * (s.comfortable_ratio || 0);
  const hasAfter = after && after.participant_count >= 2;
  const temperature_delta = Math.round(((after.room_temperature ?? 0) - (before.room_temperature ?? 0)) * 100) / 100;
  if (!hasAfter) return { improved: null, comfort_delta: 0, temperature_delta, verdict: 'Chưa đủ phản ánh mới để đánh giá.', confidence: 0.2, source: 'rules' };
  const comfort_delta = Math.round((score(after) - score(before)) * 1000) / 1000;
  const improved = comfort_delta > 0.05 ? true : comfort_delta < -0.05 ? false : null;
  return {
    improved, comfort_delta, temperature_delta, confidence: 0.6, source: 'rules',
    verdict: improved === true ? 'Điều chỉnh giúp mọi người thoải mái hơn.' : improved === false ? 'Điều chỉnh chưa cải thiện sự thoải mái.' : 'Chưa thấy thay đổi rõ rệt.',
  };
}

module.exports = { classifyFeedback, recommend, clampSetpoint, evaluate };
