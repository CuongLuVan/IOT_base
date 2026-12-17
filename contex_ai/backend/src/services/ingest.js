'use strict';
const config = require('../config');
const { nowIso, nowMs, parseTs, toDbDate } = require('../lib/time');
const { decodeFirmwareStatus, isEncryptedEnvelope } = require('../lib/firmwarePayload');

// Normalises device payloads (existing firmware format and the spec format) into one model.
function normalize(topic, data) {
  const parts = topic.split('/');
  const out = { topic, kind: 'telemetry', zoneInTopic: null };
  if (parts[0] === 'pub_c' && parts.length === 2) {
    out.deviceId = parts[1];
  } else if (parts[0] === 'office' && parts[2] === 'zone' && parts[4] === 'sensor') {
    out.zoneInTopic = parts[3];
    out.officeInTopic = parts[1];
    out.deviceId = parts[5];
    if (parts[6] === 'status') out.kind = 'status';
    else if (parts[6] !== 'telemetry') return null;
  } else {
    return null;
  }
  out.payloadDeviceId = data.deviceId || data.device_id || null;
  out.timestamp = data.timestamp;
  out.messageId = data.messageId || data.message_id || null;
  out.extra = null;
  const fw = decodeFirmwareStatus(data);
  if (fw) {
    // DeviceIOT status: {"se","va","co"} (+ "timestamp"/"nonce" when replay protection is on).
    out.kind = 'telemetry';
    out.firmware = fw;
    out.temperature = fw.metrics.temperature;
    out.humidity = fw.metrics.humidity;
    out.battery = null;
    out.status = 'online';
    out.messageId = out.messageId || (typeof data.nonce === 'string' ? `n:${data.nonce}` : null);
    out.extra = {
      service_type: fw.service, aqi: fw.metrics.aqi, pm1: fw.metrics.pm1, pm25: fw.metrics.pm25, pm10: fw.metrics.pm10,
      distance_mm: fw.metrics.distance, people_count: fw.metrics.peopleCount, output_state: fw.device.port,
    };
    return out;
  }
  if (isEncryptedEnvelope(data)) { out.kind = 'encrypted'; return out; }
  // A firmware command reply without device status ({"rc":..,"rs":..}): not a reading.
  if (data.rc !== undefined && data.metrics === undefined && data.temperature === undefined && data.temperatureC === undefined) {
    out.kind = 'reply';
    return out;
  }
  const m = data.metrics && typeof data.metrics === 'object' ? data.metrics : data;
  out.temperature = m.temperatureC ?? m.temperature ?? null;
  out.humidity = m.humidityPct ?? m.humidity ?? null;
  out.battery = m.batteryPct ?? m.battery ?? null;
  out.status = typeof data.status === 'string' ? data.status : 'online';
  return out;
}

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

/**
 * Handle one MQTT message. Never throws for bad input: returns {accepted, reason}.
 * The broker already authenticates (mTLS), authorises (ACL) and rejects replays;
 * this layer additionally checks topic/clientId/registration consistency, ranges,
 * timestamp sanity and long-window duplicates.
 */
async function handleSensorMessage(ctx, topic, buffer) {
  const { db, bus } = ctx;
  let data;
  try { data = JSON.parse(buffer.toString('utf8')); } catch (_) { return { accepted: false, reason: 'invalid_json' }; }
  if (!data || typeof data !== 'object') return { accepted: false, reason: 'invalid_payload' };

  const n = normalize(topic, data);
  if (!n) return { accepted: false, reason: 'unsupported_topic' };
  if (n.kind === 'reply') return { accepted: false, reason: 'not_telemetry' };
  // Ascon end-to-end: only the device's key holder can read it; this service has no key.
  if (n.kind === 'encrypted') return { accepted: false, reason: 'encrypted_payload' };
  if (n.payloadDeviceId && n.payloadDeviceId !== n.deviceId) {
    await ctx.audit({ action: 'ingest.rejected', objectType: 'sensor', objectId: n.deviceId, details: { reason: 'device_mismatch', topic } });
    return { accepted: false, reason: 'device_mismatch' };
  }

  const sensor = await db('sensors').where({ device_id: n.deviceId }).first();
  if (!sensor) {
    await ctx.audit({ action: 'ingest.rejected', objectType: 'sensor', objectId: n.deviceId, details: { reason: 'unregistered', topic } });
    return { accepted: false, reason: 'unregistered' };
  }
  if (n.zoneInTopic && n.zoneInTopic !== sensor.zone_id) {
    await ctx.audit({ action: 'ingest.rejected', objectType: 'sensor', objectId: sensor.id, details: { reason: 'zone_mismatch', topic } });
    return { accepted: false, reason: 'zone_mismatch' };
  }
  if (data.zone_id && data.zone_id !== sensor.zone_id) return { accepted: false, reason: 'zone_mismatch' };

  const receivedMs = nowMs();
  const recordedMs = parseTs(n.timestamp);
  const hasTs = Number.isFinite(recordedMs);
  const skewOk = hasTs && Math.abs(receivedMs - recordedMs) <= config.ingest.maxSkewSeconds * 1000;

  // Status-only message: update liveness, no reading.
  if (n.kind === 'status') {
    const status = n.status === 'offline' ? 'offline' : 'online';
    await db('sensors').where({ id: sensor.id }).update({ status, last_seen_at: status === 'online' ? nowIso() : sensor.last_seen_at });
    bus.emit('sensor_status', { sensor_id: sensor.id, zone_id: sensor.zone_id, status });
    return { accepted: true, reason: 'status' };
  }

  // De-duplication beyond the broker's 60 s nonce window.
  const dedupeKey = `${sensor.id}|${n.messageId || (hasTs ? recordedMs : 'x' + receivedMs)}`;
  if (n.messageId || hasTs) {
    const seen = await db('ingest_seen').where({ dedupe_key: dedupeKey }).first();
    if (seen) return { accepted: false, reason: 'duplicate' };
  }

  let quality = 'good';
  if (!isNum(n.temperature) || !isNum(n.humidity)) quality = 'invalid';
  else if (n.temperature < config.ingest.tempMin || n.temperature > config.ingest.tempMax ||
           n.humidity < config.ingest.humMin || n.humidity > config.ingest.humMax) quality = 'invalid';
  else if (!skewOk) quality = 'invalid'; // missing or skewed timestamp: stored, never used for decisions

  const temperature = isNum(n.temperature) ? Math.round((n.temperature + sensor.calibration_offset) * 100) / 100 : null;
  const humidity = isNum(n.humidity) ? Math.round((n.humidity + sensor.humidity_offset) * 100) / 100 : null;
  const recordedAt = hasTs ? toDbDate(recordedMs) : toDbDate(receivedMs);

  await db.transaction(async (trx) => {
    await trx('ingest_seen').insert({ dedupe_key: dedupeKey, seen_at_ms: receivedMs });
    await trx('sensor_readings').insert({
      sensor_id: sensor.id, zone_id: sensor.zone_id, temperature, humidity,
      recorded_at: recordedAt, received_at: toDbDate(receivedMs), data_quality: quality, message_id: n.messageId,
      ...(n.extra || {}),
    });
    const sensorUpdate = {
      last_seen_at: toDbDate(receivedMs), status: 'online',
      last_battery: isNum(n.battery) ? n.battery : sensor.last_battery,
    };
    if (n.firmware) {
      sensorUpdate.service_type = n.firmware.service;
      if (n.firmware.ip) sensorUpdate.last_ip = n.firmware.ip;
      if (isNum(n.firmware.device.port)) sensorUpdate.last_output_state = n.firmware.device.port;
    }
    await trx('sensors').where({ id: sensor.id }).update(sensorUpdate);
  });
  if (quality === 'good') bus.emit('reading', { sensor_id: sensor.id, zone_id: sensor.zone_id, temperature, humidity, recorded_at: recordedAt });
  if (n.extra) bus.emit('device_metrics', { sensor_id: sensor.id, zone_id: sensor.zone_id, recorded_at: recordedAt, ...n.extra });
  return { accepted: true, reason: quality === 'good' ? 'ok' : 'stored_invalid', quality };
}

// Mark sensors that stopped reporting (stale -> offline). Returns changed sensors.
async function checkSensorLiveness(ctx, now = nowMs()) {
  const { db, bus } = ctx;
  const sensors = await db('sensors').whereIn('status', ['online', 'stale']);
  const changed = [];
  for (const s of sensors) {
    const zs = await ctx.getZoneSettings(s.zone_id);
    const staleAfter = (zs ? zs.sensor_stale_after_sec : config.zoneDefaults.sensor_stale_after_sec) * 1000;
    const age = s.last_seen_at ? now - Date.parse(s.last_seen_at) : Infinity;
    let next = s.status;
    if (age > staleAfter * 3) next = 'offline';
    else if (age > staleAfter) next = 'stale';
    if (next !== s.status) {
      await db('sensors').where({ id: s.id }).update({ status: next });
      bus.emit('sensor_status', { sensor_id: s.id, zone_id: s.zone_id, status: next });
      changed.push({ id: s.id, status: next });
    }
  }
  // housekeeping for the long-window de-dupe table
  await db('ingest_seen').where('seen_at_ms', '<', now - config.ingest.dedupeWindowSeconds * 1000).del();
  return changed;
}

module.exports = { normalize, handleSensorMessage, checkSensorLiveness };
