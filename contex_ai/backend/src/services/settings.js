'use strict';
const config = require('../config');

// Effective zone settings = defaults < zone_settings row; plus zone limits.
async function getZoneSettings(db, zoneId) {
  const zone = await db('zones').where({ id: zoneId }).first();
  if (!zone) return null;
  const row = (await db('zone_settings').where({ zone_id: zoneId }).first()) || {};
  const s = { ...config.zoneDefaults };
  for (const k of Object.keys(config.zoneDefaults)) if (row[k] !== null && row[k] !== undefined) s[k] = row[k];
  s.control_locked = Boolean(s.control_locked);
  s.override_until = row.override_until || null;
  s.zone = zone;
  s.min_setpoint = zone.min_setpoint;
  s.max_setpoint = zone.max_setpoint;
  s.min_adjustment_interval = zone.min_adjustment_interval;
  s.target_humidity = zone.target_humidity;
  s.timezone = zone.timezone;
  return s;
}

const EDITABLE = Object.keys(config.zoneDefaults);
async function updateZoneSettings(db, zoneId, patch, userId, nowIsoStr) {
  const clean = {};
  for (const k of EDITABLE) if (patch[k] !== undefined) clean[k] = patch[k];
  const exists = await db('zone_settings').where({ zone_id: zoneId }).first();
  const row = { ...clean, updated_by: userId, updated_at: nowIsoStr };
  if (exists) await db('zone_settings').where({ zone_id: zoneId }).update(row);
  else await db('zone_settings').insert({ zone_id: zoneId, ...row });
}
module.exports = { getZoneSettings, updateZoneSettings, EDITABLE };
