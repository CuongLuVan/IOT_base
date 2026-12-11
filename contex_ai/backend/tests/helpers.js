'use strict';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-test-secret-test-secret-123456';
process.env.INTERNAL_API_TOKEN = 'internal-test-token';
process.env.FEEDBACK_MIN_INTERVAL_SEC = '0';
process.env.AI_SERVICE_URL = '';

const http = require('http');
const { createDb } = require('../src/db');
const { seed } = require('../src/seed');
const { createContext } = require('../src/context');
const { createApp } = require('../src/app');
const { nowIso } = require('../src/lib/time');

const silent = { info() {}, warn() {}, error() {} };

async function setup({ overrides = {} } = {}) {
  const db = createDb({ client: 'sqlite', filename: ':memory:' });
  const creds = await seed(db, { print: false });
  const ctx = createContext({ db, log: silent, overrides: { pushRetryDelayMs: 1, ...overrides } });
  ctx.config.ac.simulate = false;
  const sent = [];
  ctx.mqtt = { connected: () => true, publish: async (topic, payload) => { sent.push({ topic, payload }); }, stop() {} };
  const server = http.createServer(createApp(ctx));
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const api = async (method, path, { token, body, headers } = {}) => {
    const res = await fetch(base + path, {
      method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    let json = null; try { json = await res.json(); } catch (_) { /* empty */ }
    return { status: res.status, body: json };
  };
  const password = Object.fromEntries(creds.map((c) => [c.username, c.password]));
  const login = async (u) => (await api('POST', '/api/auth/login', { body: { username: u, password: password[u] } })).body.token;
  const close = async () => { await new Promise((r) => server.close(r)); await db.destroy(); };
  return { db, ctx, api, login, close, sent, base };
}

// Insert a good reading directly (bypasses MQTT).
async function reading(db, sensorId, zoneId, temperature, humidity = 60, ageSec = 5) {
  const t = new Date(Date.now() - ageSec * 1000).toISOString();
  await db('sensor_readings').insert({ sensor_id: sensorId, zone_id: zoneId, temperature, humidity, recorded_at: t, received_at: nowIso(), data_quality: 'good' });
  await db('sensors').where({ id: sensorId }).update({ last_seen_at: t, status: 'online' });
}

module.exports = { setup, reading, silent };
