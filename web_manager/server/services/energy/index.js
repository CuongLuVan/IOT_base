'use strict';
const knex = require('../../config/knex.js');
const mqttService = require('../mqtt/mqttService.js');
const { createEnergyService } = require('./energyService.js');

/**
 * Singleton + MQTT hook: every message on a device publish topic (pub_c/<id>)
 * that carries "pw" is stored. Devices without metering hardware never send
 * "pw", so nothing is stored for them. Firmware support is not written yet:
 * see docs/Energy.md for the payload a metering device must send.
 */
const service = createEnergyService({ db: knex });
const deviceIds = new Map(); // publish topic -> {id, at}
const CACHE_MS = 60000;
let tableMissing = false;

async function deviceIdOf(topic) {
  const hit = deviceIds.get(topic);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.id;
  const row = await knex('mqtt_microservice').where({ mqtt_pub: topic, deleteflag: 0 }).first('mqtt_microservice_id');
  const id = row ? row.mqtt_microservice_id : null;
  deviceIds.set(topic, { id, at: Date.now() });
  return id;
}

async function onMessage(item) {
  if (tableMissing || typeof item.payload !== 'string' || item.payload.indexOf('"pw"') < 0) return;
  let data;
  try { data = JSON.parse(item.payload); } catch (_) { return; }
  if (!data || typeof data.pw !== 'object' || data.pw === null) return;
  const id = await deviceIdOf(item.topic);
  if (!id) return;
  await service.ingest(id, data.pw, item.time ? new Date(item.time) : new Date());
}

mqttService.on('message', (item) => {
  onMessage(item).catch((e) => {
    if (/energy_readings/.test(e.message) && /exist/i.test(e.message)) { tableMissing = true; console.warn('[Energy] run the migrations (energy_readings missing)'); return; }
    console.warn('[Energy] ingest failed:', e.message);
  });
});

// Keep 400 days of readings.
setInterval(() => { service.prune(400).catch(() => undefined); }, 24 * 3600 * 1000).unref();

module.exports = service;
