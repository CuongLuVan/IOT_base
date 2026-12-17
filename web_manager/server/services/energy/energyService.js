'use strict';
const { parsePower, energyDelta, detectAnomalies } = require('./energyCalc.js');
const { DEFAULT_TARIFF, validateTariff, costOf } = require('./tariff.js');

/**
 * Lưu số đo điện, tính kWh / chi phí, cảnh báo bất thường (docs/Energy.md).
 * db: knex. Bảng: energy_readings, energy_settings, energy_alerts (migration 20261217100000).
 *
 * - Lưu tối đa 1 bản ghi / thiết bị / minIntervalS (mặc định 10 s); bản tin dày hơn
 *   được gộp vào lần sau (kWh tích lũy không mất vì delta tính từ bản ghi đã lưu).
 * - Mỗi loại cảnh báo chỉ ghi lại sau alertCooldownS (mặc định 30 phút) nếu cảnh báo
 *   trước chưa được xác nhận.
 */
const SETTING_FIELDS = ['max_power_w', 'min_voltage', 'max_voltage', 'max_current', 'daily_kwh_limit'];
const TZ_DEFAULT = 'Asia/Ho_Chi_Minh';

function localParts(date, timeZone) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(date).map((p) => [p.type, p.value]));
  return { day: `${parts.year}-${parts.month}-${parts.day}`, month: `${parts.year}-${parts.month}`, minute: Number(parts.hour) * 60 + Number(parts.minute) };
}

// UTC instant of local midnight at the start of the local day / month containing date.
function localStart(date, timeZone, unit) {
  const p = localParts(date, timeZone);
  const [y, m, d] = p.day.split('-').map(Number);
  const guess = Date.UTC(y, m - 1, unit === 'month' ? 1 : d);
  // offset of the zone at that moment (zones without DST in practice; recompute once)
  const off = (t) => {
    const q = localParts(new Date(t), timeZone);
    const [yy, mm, dd] = q.day.split('-').map(Number);
    return Date.UTC(yy, mm - 1, dd, Math.floor(q.minute / 60), q.minute % 60) - t;
  };
  let t = guess - off(guess);
  t = guess - off(t);
  return new Date(t);
}

function createEnergyService({ db, now = () => new Date(), timeZone = TZ_DEFAULT, minIntervalS = 10, alertCooldownS = 1800, notify = null, log = console }) {
  const last = new Map(); // device id -> {recordedAt, power, meterKwh}
  const recentPowers = new Map(); // device id -> [W] (last 60 stored readings)

  async function previous(id) {
    if (last.has(id)) return last.get(id);
    const row = await db('energy_readings').where({ mqtt_microservice_id: id }).orderBy('recorded_at', 'desc').first();
    const prev = row ? { recordedAt: new Date(row.recorded_at).getTime(), power: row.power, meterKwh: row.meter_kwh } : null;
    last.set(id, prev);
    return prev;
  }

  async function settings(id) {
    const row = await db('energy_settings').where({ mqtt_microservice_id: id }).first();
    let tariff = DEFAULT_TARIFF;
    if (row && row.tariff) {
      try { tariff = validateTariff(JSON.parse(row.tariff)); } catch (e) { log.warn('[Energy] bad tariff for device ' + id + ': ' + e.message); }
    }
    const out = { mqtt_microservice_id: id, tariff };
    for (const f of SETTING_FIELDS) out[f] = row && row[f] !== null && row[f] !== undefined ? Number(row[f]) : null;
    return out;
  }

  async function saveSettings(id, input, actor) {
    const row = { mqtt_microservice_id: id, updated_at: now(), updated_by: actor || null };
    for (const f of SETTING_FIELDS) {
      if (input[f] === undefined) continue;
      if (input[f] === null || input[f] === '') { row[f] = null; continue; }
      const n = Number(input[f]);
      if (!Number.isFinite(n) || n <= 0 || n > 1e6) throw Object.assign(new Error(f + ' phải là số dương'), { status: 400 });
      row[f] = n;
    }
    if (row.min_voltage && row.max_voltage && row.min_voltage >= row.max_voltage) {
      throw Object.assign(new Error('min_voltage phải nhỏ hơn max_voltage'), { status: 400 });
    }
    if (input.tariff !== undefined) {
      try { row.tariff = input.tariff === null ? null : JSON.stringify(validateTariff(input.tariff)); } catch (e) { throw Object.assign(e, { status: 400 }); }
    }
    const exists = await db('energy_settings').where({ mqtt_microservice_id: id }).first();
    if (exists) await db('energy_settings').where({ mqtt_microservice_id: id }).update(row);
    else await db('energy_settings').insert(row);
    return settings(id);
  }

  async function kwhBetween(id, from, to) {
    const r = await db('energy_readings').where({ mqtt_microservice_id: id }).andWhere('recorded_at', '>=', from).andWhere('recorded_at', '<', to).sum({ kwh: 'delta_kwh' }).first();
    return Number((r && r.kwh) || 0);
  }

  async function raiseAlerts(id, list, at) {
    const raised = [];
    for (const a of list) {
      const recent = await db('energy_alerts').where({ mqtt_microservice_id: id, kind: a.kind }).whereNull('acknowledged_at')
        .andWhere('raised_at', '>', new Date(at.getTime() - alertCooldownS * 1000)).first();
      if (recent) continue;
      await db('energy_alerts').insert({ mqtt_microservice_id: id, kind: a.kind, value: a.value, threshold: a.threshold, message: a.message.slice(0, 255), raised_at: at });
      raised.push(a);
    }
    if (raised.length && notify) {
      try { await notify(id, raised); } catch (e) { log.warn('[Energy] notify failed: ' + e.message); }
    }
    return raised;
  }

  /** One "pw" object from a device status message. Returns {stored, deltaKwh, alerts} or null. */
  async function ingest(id, pw, recordedAt = now()) {
    const reading = parsePower(pw);
    if (!reading) return null;
    const at = recordedAt instanceof Date ? recordedAt : new Date(recordedAt);
    const prev = await previous(id);
    if (prev && at.getTime() - prev.recordedAt < minIntervalS * 1000) return { stored: false, deltaKwh: 0, alerts: [] };
    const d = energyDelta(prev, Object.assign({ recordedAt: at.getTime() }, reading));
    await db('energy_readings').insert({
      mqtt_microservice_id: id, recorded_at: at, voltage: reading.v, current: reading.a, power: reading.w,
      power_factor: reading.pf, frequency: reading.hz, meter_kwh: reading.kwh, delta_kwh: d.deltaKwh, source: d.source,
    });
    last.set(id, { recordedAt: at.getTime(), power: reading.w, meterKwh: reading.kwh });
    const window = recentPowers.get(id) || [];
    const cfg = await settings(id);
    const todayKwh = await kwhBetween(id, localStart(at, timeZone, 'day'), new Date(at.getTime() + 1));
    const alerts = await raiseAlerts(id, detectAnomalies(reading, cfg, { todayKwh, recentPowers: window }), at);
    if (reading.w !== null) { window.push(reading.w); if (window.length > 60) window.shift(); recentPowers.set(id, window); }
    if (d.counterReset) log.warn('[Energy] meter counter reset on device ' + id);
    return { stored: true, deltaKwh: d.deltaKwh, alerts };
  }

  /**
   * kWh and cost for [from, to), grouped by local day or month.
   * Tiered pricing counts the month's kWh from local day 1, also before "from".
   */
  async function summary(id, { from, to, groupBy = 'day' } = {}) {
    const end = to ? new Date(to) : now();
    const start = from ? new Date(from) : localStart(end, timeZone, 'month');
    if (!(start < end)) throw Object.assign(new Error('from phải trước to'), { status: 400 });
    if (end - start > 400 * 86400000) throw Object.assign(new Error('Tối đa 400 ngày'), { status: 400 });
    const cfg = await settings(id);
    const monthStart = localStart(start, timeZone, 'month');
    const before = {};
    if (monthStart < start) before[localParts(start, timeZone).month] = await kwhBetween(id, monthStart, start);
    const rows = await db('energy_readings').where({ mqtt_microservice_id: id }).andWhere('recorded_at', '>=', start).andWhere('recorded_at', '<', end)
      .orderBy('recorded_at', 'asc').select('recorded_at', 'delta_kwh', 'power');
    const buckets = new Map();
    const series = [];
    let peak = null;
    for (const r of rows) {
      const at = new Date(r.recorded_at);
      const p = localParts(at, timeZone);
      const item = { deltaKwh: Number(r.delta_kwh) || 0, localMinute: p.minute, monthKey: p.month };
      series.push(item);
      const key = groupBy === 'month' ? p.month : p.day;
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key).push(item);
      if (r.power !== null && (peak === null || r.power > peak.power)) peak = { power: r.power, at };
    }
    // Per-bucket cost must use the running month total, so price the whole series once
    // in order and attribute each step's cost to its bucket.
    const used = Object.assign({}, before);
    const groups = [];
    for (const [key, items] of buckets) {
      const c = costOf(cfg.tariff, items, used);
      for (const it of items) used[it.monthKey] = (used[it.monthKey] || 0) + it.deltaKwh;
      groups.push(Object.assign({ period: key }, c));
    }
    const total = costOf(cfg.tariff, series, before);
    return { mqtt_microservice_id: id, from: start, to: end, timeZone, tariff: cfg.tariff, total, groups, peak, readings: rows.length };
  }

  async function latest(id) {
    const row = await db('energy_readings').where({ mqtt_microservice_id: id }).orderBy('recorded_at', 'desc').first();
    return row || null;
  }

  async function alerts(id, { includeAcknowledged = false, limit = 100 } = {}) {
    const q = db('energy_alerts').where({ mqtt_microservice_id: id }).orderBy('raised_at', 'desc').limit(Math.min(Math.max(Number(limit) || 100, 1), 500));
    if (!includeAcknowledged) q.whereNull('acknowledged_at');
    return q;
  }

  async function acknowledge(id, alertId, actor) {
    const n = await db('energy_alerts').where({ mqtt_microservice_id: id, energy_alert_id: Number(alertId) || 0 }).whereNull('acknowledged_at')
      .update({ acknowledged_at: now(), acknowledged_by: actor || null });
    return { acknowledged: n > 0 };
  }

  async function prune(keepDays = 400) {
    return db('energy_readings').where('recorded_at', '<', new Date(now().getTime() - keepDays * 86400000)).del();
  }

  return { ingest, summary, latest, settings, saveSettings, alerts, acknowledge, prune, _localStart: localStart };
}

module.exports = { createEnergyService, localStart, localParts, SETTING_FIELDS };
