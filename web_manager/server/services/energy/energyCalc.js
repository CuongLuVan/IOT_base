'use strict';
/**
 * Điện năng cho thiết bị có phần cứng đo điện (docs/Energy.md). Logic thuần.
 *
 * Payload chuẩn trong bản tin trạng thái thiết bị (pub_c/<id>):
 *   "pw":{"v":230.1,"a":1.23,"w":280.5,"pf":0.98,"hz":50.0,"kwh":12.345}
 *   v điện áp (V), a dòng (A), w công suất tác dụng (W), pf hệ số công suất,
 *   hz tần số, kwh bộ đếm điện năng của chip đo (tùy chọn; PZEM-004T có).
 *
 * kWh giữa hai bản tin:
 *   - có "kwh": hiệu hai lần đọc; bộ đếm lùi (reset / thay chip) -> 0 cho lần đó;
 *     tăng phi lý (> công suất tối đa x thời gian) -> bỏ, ghi nhận như reset;
 *   - không có: tích phân hình thang công suất; khoảng trống > maxGapS (mất kết
 *     nối) không tích phân để không bịa điện năng.
 */
const LIMITS = { v: [0, 500], a: [0, 200], w: [0, 100000], pf: [0, 1], hz: [40, 70], kwh: [0, 1e9] };
const MAX_GAP_S = 300;

function parsePower(pw) {
  if (!pw || typeof pw !== 'object') return null;
  const out = {};
  for (const [key, [min, max]] of Object.entries(LIMITS)) {
    const n = pw[key] === undefined || pw[key] === null ? null : Number(pw[key]);
    out[key] = n !== null && Number.isFinite(n) && n >= min && n <= max ? n : null;
  }
  if (out.w === null && out.v !== null && out.a !== null) out.w = out.v * out.a * (out.pf === null ? 1 : out.pf);
  if (out.w === null && out.kwh === null) return null;
  return out;
}

/**
 * prev: {recordedAt (ms), power, meterKwh} or null; cur: parsePower() + recordedAt.
 * Returns {deltaKwh, source, counterReset}.
 */
function energyDelta(prev, cur, { maxGapS = MAX_GAP_S, maxPowerW = LIMITS.w[1] } = {}) {
  if (!prev) return { deltaKwh: 0, source: cur.kwh !== null ? 'meter' : 'integrated', counterReset: false };
  const dtS = (cur.recordedAt - prev.recordedAt) / 1000;
  if (!(dtS > 0)) return { deltaKwh: 0, source: 'meter', counterReset: false };
  if (cur.kwh !== null && prev.meterKwh !== null && prev.meterKwh !== undefined) {
    const d = cur.kwh - prev.meterKwh;
    const plausibleMax = (maxPowerW * Math.max(dtS, 1)) / 3600000;
    if (d < 0 || d > plausibleMax) return { deltaKwh: 0, source: 'meter', counterReset: true };
    return { deltaKwh: d, source: 'meter', counterReset: false };
  }
  if (dtS > maxGapS || cur.w === null || prev.power === null || prev.power === undefined) {
    return { deltaKwh: 0, source: 'integrated', counterReset: false };
  }
  return { deltaKwh: ((prev.power + cur.w) / 2) * dtS / 3600000, source: 'integrated', counterReset: false };
}

/**
 * Anomalies of one reading. settings: {max_power_w, max_current, min_voltage, max_voltage,
 * daily_kwh_limit}; context: {todayKwh, recentPowers: [W...]}.
 * Spike: power > mean + 4·σ of the recent window and > 1.5·mean and > 100 W (needs >= 20 samples).
 */
function detectAnomalies(reading, settings = {}, context = {}) {
  const out = [];
  const add = (kind, value, threshold, message) => out.push({ kind, value, threshold, message });
  const s = settings || {};
  if (s.max_power_w && reading.w !== null && reading.w > s.max_power_w) add('over_power', reading.w, s.max_power_w, `Công suất ${reading.w.toFixed(0)} W vượt ${s.max_power_w} W`);
  if (s.max_current && reading.a !== null && reading.a > s.max_current) add('over_current', reading.a, s.max_current, `Dòng ${reading.a.toFixed(2)} A vượt ${s.max_current} A`);
  if (s.min_voltage && reading.v !== null && reading.v < s.min_voltage) add('under_voltage', reading.v, s.min_voltage, `Điện áp ${reading.v.toFixed(1)} V thấp hơn ${s.min_voltage} V`);
  if (s.max_voltage && reading.v !== null && reading.v > s.max_voltage) add('over_voltage', reading.v, s.max_voltage, `Điện áp ${reading.v.toFixed(1)} V cao hơn ${s.max_voltage} V`);
  if (s.daily_kwh_limit && Number.isFinite(context.todayKwh) && context.todayKwh > s.daily_kwh_limit) {
    add('daily_limit', context.todayKwh, s.daily_kwh_limit, `Điện năng hôm nay ${context.todayKwh.toFixed(2)} kWh vượt ${s.daily_kwh_limit} kWh`);
  }
  const window = (context.recentPowers || []).filter(Number.isFinite);
  if (reading.w !== null && window.length >= 20) {
    const mean = window.reduce((a, b) => a + b, 0) / window.length;
    const sd = Math.sqrt(window.reduce((a, b) => a + (b - mean) ** 2, 0) / window.length);
    const limit = mean + 4 * sd;
    if (reading.w > limit && reading.w > 1.5 * mean && reading.w > 100) {
      add('spike', reading.w, Math.round(limit), `Công suất tăng đột biến ${reading.w.toFixed(0)} W (bình thường ~${mean.toFixed(0)} W)`);
    }
  }
  return out;
}

module.exports = { parsePower, energyDelta, detectAnomalies, LIMITS, MAX_GAP_S };
