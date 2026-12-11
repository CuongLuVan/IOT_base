'use strict';
require('./helpers');
const test = require('node:test');
const assert = require('node:assert/strict');
const { computeConsensus } = require('../src/services/voting');
const { representative, slopePerHour } = require('../src/services/aggregation');
const { clampSetpoint, recommend, classifyFeedback } = require('../src/services/ruleEngine');
const { sign, canonicalize } = require('../src/lib/canonical');
const { normalize } = require('../src/services/ingest');
const { buildCommandPayload } = require('../src/services/acAdapter');
const crypto = require('crypto');

const NOW = Date.parse('2026-12-11T09:30:00Z');
const fb = (feeling, intensity, minAgo = 5, u = Math.random()) => ({ user_id: String(u), feeling, intensity, created_at: new Date(NOW - minAgo * 60000).toISOString() });
const opts = { now: NOW, windowMin: 60, headcount: 23, minParticipants: 3, minParticipationRatio: 0.3, consensusThreshold: 0.6 };

test('consensus: spec example (1/3/12/5/2) is comfortable majority with a hot minority', () => {
  const list = [fb('cold', 2), ...Array(3).fill().map(() => fb('cold', 1)), ...Array(12).fill().map(() => fb('comfortable', 0)),
    ...Array(5).fill().map(() => fb('hot', 1)), ...Array(2).fill().map(() => fb('hot', 2))];
  const c = computeConsensus(list, opts);
  assert.equal(c.participant_count, 23);
  assert.equal(c.majority, 'comfortable');
  assert.ok(c.hot_ratio > c.cold_ratio);
  assert.ok(c.minority_ratio > 0.3);
});

test('consensus: too few participants gives no conclusion', () => {
  const c = computeConsensus([fb('hot', 2), fb('hot', 2)], opts);
  assert.equal(c.consensus, 'insufficient');
});

test('consensus: clear hot majority; old votes weigh less and out-of-window votes are ignored', () => {
  const hot = Array(10).fill().map(() => fb('hot', 1, 2));
  const old = Array(6).fill().map(() => fb('cold', 1, 55));
  const gone = Array(20).fill().map(() => fb('cold', 2, 120));
  const c = computeConsensus([...hot, ...old, ...gone], { ...opts, headcount: 20 });
  assert.equal(c.participant_count, 16);
  assert.equal(c.consensus, 'hot');
  assert.ok(c.hot_ratio > 0.6);
});

test('consensus: split opinions are not a consensus', () => {
  const list = [...Array(5).fill().map(() => fb('hot', 1)), ...Array(5).fill().map(() => fb('cold', 1)), ...Array(2).fill().map(() => fb('comfortable', 0))];
  assert.equal(computeConsensus(list, { ...opts, headcount: 15 }).consensus, 'split');
});

test('representative: faulty sensor is excluded when 3+ sensors; 2 disagreeing sensors => degraded', () => {
  const ok = representative([{ sensor_id: 'a', temperature: 28, humidity: 60, weight: 1 }, { sensor_id: 'b', temperature: 28.4, humidity: 62, weight: 1 }, { sensor_id: 'c', temperature: 45, humidity: 10, weight: 1 }], 3);
  assert.deepEqual(ok.outliers, ['c']);
  assert.equal(ok.quality, 'good');
  assert.ok(Math.abs(ok.temperature - 28.2) < 0.01);
  const bad = representative([{ sensor_id: 'a', temperature: 24, humidity: 60, weight: 1 }, { sensor_id: 'b', temperature: 31, humidity: 60, weight: 1 }], 3);
  assert.equal(bad.quality, 'degraded');
  assert.equal(representative([], 3).quality, 'none');
});

test('trend slope in degC/hour', () => {
  const pts = Array.from({ length: 10 }, (_, i) => ({ t: i * 5 * 60000, v: 26 + i * 0.1 }));
  assert.ok(Math.abs(slopePerHour(pts) - 1.2) < 0.05);
  assert.equal(slopePerHour(pts.slice(0, 2)), 0);
});

test('safety clamp never exceeds limits or step', () => {
  const lim = { current_setpoint: 27, min_setpoint: 24, max_setpoint: 28, max_step: 2 };
  assert.equal(clampSetpoint(18, lim), 25);
  assert.equal(clampSetpoint(40, lim), 28);
  assert.equal(clampSetpoint('abc', lim), 27);
  assert.equal(clampSetpoint(24, { ...lim, current_setpoint: 24, min_setpoint: 24 }), 24);
});

test('rule engine: hot majority lowers setpoint, respects limits, keeps on bad data', () => {
  const base = { zone_id: 'z', current_room_temperature: 29, current_humidity: 70, current_setpoint: 27, min_setpoint: 24, max_setpoint: 28, max_step: 2, hot_ratio: 0.8, cold_ratio: 0.05, comfortable_ratio: 0.15, avg_intensity: 1.4, trend_per_hour: 0, data_quality: 'good' };
  const r = recommend(base);
  assert.equal(r.recommended_setpoint, 26);
  assert.equal(r.suggested_action, 'decrease_room_temperature');
  assert.equal(recommend({ ...base, current_setpoint: 24 }).suggested_action, 'keep');
  assert.equal(recommend({ ...base, data_quality: 'stale' }).suggested_action, 'keep');
});

test('feedback classification: negation and conflict handling', () => {
  assert.equal(classifyFeedback({ comment: 'Chỗ tôi ngồi khá lạnh', feeling: undefined }).classification, 'cold');
  assert.equal(classifyFeedback({ comment: 'không nóng', feeling: undefined }).classification, 'comfortable');
  const c = classifyFeedback({ comment: 'phòng rất nóng', feeling: 'cold', intensity: 1 });
  assert.equal(c.classification, 'cold');
  assert.equal(c.conflict, true);
});

test('HMAC signing matches the broker algorithm (canonical sorted JSON, hmac-sha256 hex)', () => {
  const body = { b: 2, a: { z: 1, y: [3, 1] }, timestamp: 't', nonce: 'n' };
  const s = sign(body, 'climate_backend', 'secret');
  const expected = crypto.createHmac('sha256', 'secret').update(canonicalize(body)).digest('hex');
  assert.equal(s.signature, expected);
  assert.equal(s.keyId, 'climate_backend');
  assert.equal(canonicalize({ b: 1, a: 2 }), '{"a":2,"b":1}');
});

test('AC command payload has timestamp and unique nonce (broker replay rules)', () => {
  const a = buildCommandPayload({ command_id: 'c1', temperature: 26, requested_by: 'u', proposal_id: 'p' });
  const b = buildCommandPayload({ command_id: 'c1', temperature: 26, requested_by: 'u', proposal_id: 'p' });
  assert.ok(a.nonce && a.timestamp);
  assert.notEqual(a.nonce, b.nonce);
  assert.equal(a.command_id, b.command_id);
});

test('ingest normalize: device topic and spec topic', () => {
  const n = normalize('pub_c/sp001data1', { deviceId: 'sp001data1', metrics: { temperatureC: 29.2, humidityPct: 70, batteryPct: 90 }, timestamp: 'x' });
  assert.equal(n.deviceId, 'sp001data1'); assert.equal(n.temperature, 29.2); assert.equal(n.humidity, 70);
  const m = normalize('office/hq/zone/office_a/sensor/s1/telemetry', { temperature: 20, humidity: 50 });
  assert.equal(m.zoneInTopic, 'office_a'); assert.equal(m.deviceId, 's1');
  assert.equal(normalize('foo/bar', {}), null);
});
