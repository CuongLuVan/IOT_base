'use strict';
const config = require('../config');
const { nowMs, toDbDate } = require('../lib/time');

async function fetchWeather(office, fetchImpl = globalThis.fetch) {
  const url = `${config.weather.url}?latitude=${office.latitude}&longitude=${office.longitude}` +
    '&current=temperature_2m,relative_humidity_2m,weather_code&daily=temperature_2m_max&forecast_days=1&timezone=auto';
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`weather http ${res.status}`);
  const j = await res.json();
  return {
    outdoor_temperature: j.current && j.current.temperature_2m,
    outdoor_humidity: j.current && j.current.relative_humidity_2m,
    weather_condition: j.current ? String(j.current.weather_code) : null,
    forecast_temp_max: j.daily && j.daily.temperature_2m_max ? j.daily.temperature_2m_max[0] : null,
  };
}

// Weather is advisory only: failure never blocks the pipeline.
async function refreshAll(ctx, fetchImpl) {
  if (!config.weather.enabled) return [];
  const offices = await ctx.db('offices').whereNotNull('latitude').whereNotNull('longitude');
  const done = [];
  for (const o of offices) {
    try {
      const w = await fetchWeather(o, fetchImpl);
      await ctx.db('weather_readings').insert({ office_id: o.id, source: config.weather.source, ...w, forecast_at: toDbDate(nowMs()), fetched_at: toDbDate(nowMs()) });
      done.push(o.id);
    } catch (e) { ctx.log.warn(`weather refresh failed for ${o.id}: ${e.message}`); }
  }
  return done;
}

async function latest(db, officeId, maxAgeMin = 120) {
  const r = await db('weather_readings').where({ office_id: officeId }).orderBy('fetched_at', 'desc').first();
  if (!r || nowMs() - Date.parse(r.fetched_at) > maxAgeMin * 60000) return null;
  return r;
}
module.exports = { fetchWeather, refreshAll, latest };
