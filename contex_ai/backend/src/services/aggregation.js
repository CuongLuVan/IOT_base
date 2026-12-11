'use strict';
const { nowMs, toDbDate } = require('../lib/time');

function median(arr) {
  const a = [...arr].sort((x, y) => x - y);
  const m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}

// Pure: choose representative zone values from the latest reading of each sensor.
// Outliers (far from the median) are excluded; with only two disagreeing sensors the
// result is flagged "degraded" because we cannot tell which one is wrong.
function representative(latest, outlierDelta) {
  if (!latest.length) return { quality: 'none', temperature: null, humidity: null, used: [], outliers: [] };
  const med = median(latest.map((r) => r.temperature));
  let used = latest.filter((r) => Math.abs(r.temperature - med) <= outlierDelta);
  const outliers = latest.filter((r) => !used.includes(r)).map((r) => r.sensor_id);
  let quality = 'good';
  if (latest.length === 2) {
    const diff = Math.abs(latest[0].temperature - latest[1].temperature);
    if (diff > outlierDelta) { used = latest; quality = 'degraded'; }
  } else if (outliers.length) {
    quality = used.length >= 2 ? 'good' : 'degraded';
    if (!used.length) used = latest;
  }
  const w = (r) => (r.weight > 0 ? r.weight : 1);
  const sw = used.reduce((a, r) => a + w(r), 0);
  const temperature = used.reduce((a, r) => a + r.temperature * w(r), 0) / sw;
  const hum = used.filter((r) => Number.isFinite(r.humidity));
  const sh = hum.reduce((a, r) => a + w(r), 0);
  const humidity = sh ? hum.reduce((a, r) => a + r.humidity * w(r), 0) / sh : null;
  return {
    quality, temperature: Math.round(temperature * 100) / 100,
    humidity: humidity === null ? null : Math.round(humidity * 100) / 100,
    used: used.map((r) => r.sensor_id), outliers,
  };
}

// Least-squares slope in °C per hour over [{t(ms), v}]. Needs >=3 points spanning >=5 min.
function slopePerHour(points) {
  if (points.length < 3) return 0;
  const t0 = points[0].t;
  const xs = points.map((p) => (p.t - t0) / 3600000);
  if (xs[xs.length - 1] < 5 / 60) return 0;
  const n = points.length;
  const mx = xs.reduce((a, b) => a + b, 0) / n;
  const my = points.reduce((a, p) => a + p.v, 0) / n;
  let num = 0; let den = 0;
  for (let i = 0; i < n; i++) { num += (xs[i] - mx) * (points[i].v - my); den += (xs[i] - mx) ** 2; }
  return den ? Math.round((num / den) * 100) / 100 : 0;
}

async function zoneClimate(db, zoneId, settings, now = nowMs()) {
  const staleMs = settings.sensor_stale_after_sec * 1000;
  const sensors = await db('sensors').where({ zone_id: zoneId });
  const latest = [];
  for (const s of sensors) {
    const r = await db('sensor_readings').where({ sensor_id: s.id, data_quality: 'good' }).orderBy('recorded_at', 'desc').first();
    if (r && now - Date.parse(r.recorded_at) <= staleMs) latest.push({ sensor_id: s.id, temperature: r.temperature, humidity: r.humidity, weight: s.weight });
  }
  const rep = representative(latest, settings.sensor_outlier_delta);
  const out = {
    zone_id: zoneId, sensors_total: sensors.length, sensors_fresh: latest.length, ...rep, trend_per_hour: 0,
    stale: latest.length === 0, as_of: toDbDate(now),
  };
  if (!latest.length) { out.quality = sensors.length ? 'stale' : 'none'; return out; }
  const since = toDbDate(now - 45 * 60000);
  const rows = await db('sensor_readings').where({ zone_id: zoneId, data_quality: 'good' }).andWhere('recorded_at', '>=', since).orderBy('recorded_at', 'asc');
  const buckets = new Map();
  for (const r of rows) {
    const k = Math.floor(Date.parse(r.recorded_at) / 60000);
    const b = buckets.get(k) || { sum: 0, n: 0 };
    b.sum += r.temperature; b.n += 1; buckets.set(k, b);
  }
  out.trend_per_hour = slopePerHour([...buckets.entries()].map(([k, b]) => ({ t: k * 60000, v: b.sum / b.n })));
  return out;
}

module.exports = { representative, slopePerHour, zoneClimate, median };
