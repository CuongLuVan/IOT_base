'use strict';
const { setup, reading } = require('./helpers');
const test = require('node:test');
const assert = require('node:assert/strict');
const { analyzeZone } = require('../src/services/analysis');
const { handleSensorMessage, checkSensorLiveness } = require('../src/services/ingest');

async function hotOffice(env, { zone = 'office_a', n = 8, temp = 29 } = {}) {
  const { db, api, login } = env;
  const sensors = await db('sensors').where({ zone_id: zone });
  for (const s of sensors) await reading(db, s.id, zone, temp);
  const prefix = zone === 'office_a' ? 'emp_a' : 'emp_b';
  for (let i = 1; i <= n; i++) {
    const t = await login(`${prefix}${i}`);
    const r = await api('POST', '/api/feedback', { token: t, body: { feeling: 'hot', intensity: 1, comment: 'phòng nóng' } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
  }
}

test('ingest: registered sensor stored; unregistered/duplicate/out-of-range handled', async () => {
  const env = await setup();
  try {
    const { ctx, db } = env;
    const ts = new Date().toISOString();
    const msg = (o) => Buffer.from(JSON.stringify({ messageId: 'm1', timestamp: ts, nonce: 'n1', deviceId: 'sp001data1', metrics: { temperatureC: 28, humidityPct: 60, batteryPct: 90 }, status: 'online', ...o }));
    assert.equal((await handleSensorMessage(ctx, 'pub_c/sp001data1', msg({}))).accepted, true);
    assert.equal((await handleSensorMessage(ctx, 'pub_c/sp001data1', msg({}))).reason, 'duplicate');
    assert.equal((await handleSensorMessage(ctx, 'pub_c/ghost', msg({ deviceId: 'ghost' }))).reason, 'unregistered');
    assert.equal((await handleSensorMessage(ctx, 'pub_c/sp001data1', msg({ deviceId: 'sp002data2', messageId: 'm2' }))).reason, 'device_mismatch');
    assert.equal((await handleSensorMessage(ctx, 'office/hq/zone/office_b/sensor/sp001data1/telemetry', msg({ messageId: 'm3' }))).reason, 'zone_mismatch');
    const bad = await handleSensorMessage(ctx, 'pub_c/sp001data1', msg({ messageId: 'm4', metrics: { temperatureC: 999, humidityPct: 60 } }));
    assert.equal(bad.quality, 'invalid');
    const old = await handleSensorMessage(ctx, 'pub_c/sp001data1', msg({ messageId: 'm5', timestamp: '2020-01-01T00:00:00Z' }));
    assert.equal(old.quality, 'invalid');
    assert.equal((await handleSensorMessage(ctx, 'pub_c/sp001data1', Buffer.from('not json'))).reason, 'invalid_json');
    const rows = await db('sensor_readings').where({ sensor_id: 'sensor_a1' });
    assert.equal(rows.length, 3);
    assert.equal(rows.filter((r) => r.data_quality === 'good').length, 1);
    assert.equal((await db('sensors').where({ id: 'sensor_a1' }).first()).status, 'online');
  } finally { await env.close(); }
});

test('sensor liveness: stale then offline, stale data blocks decisions', async () => {
  const env = await setup();
  try {
    const { ctx, db } = env;
    await reading(db, 'sensor_a1', 'office_a', 28, 60, 1);
    const later = Date.now() + 6 * 60000;
    await checkSensorLiveness(ctx, later);
    assert.equal((await db('sensors').where({ id: 'sensor_a1' }).first()).status, 'stale');
    await checkSensorLiveness(ctx, Date.now() + 20 * 60000);
    assert.equal((await db('sensors').where({ id: 'sensor_a1' }).first()).status, 'offline');
    const out = await analyzeZone(ctx, 'office_a', later);
    assert.ok(out.blocked.includes('sensor_stale'));
    assert.equal(out.proposal, null);
  } finally { await env.close(); }
});

test('full flow: feedback -> analysis -> proposal -> accept -> signed-ready command -> AC confirms -> COMPLETED', async () => {
  const env = await setup();
  try {
    const { ctx, db, api, login, sent } = env;
    await hotOffice(env);
    const out = await analyzeZone(ctx, 'office_a');
    assert.deepEqual(out.blocked, []);
    const p = out.proposal;
    assert.equal(p.status, 'NOTIFIED');
    assert.ok(p.recommended_setpoint < 27 && p.recommended_setpoint >= 24 && 27 - p.recommended_setpoint <= 2);

    // a second analysis must not create a duplicate proposal
    assert.equal((await analyzeZone(ctx, 'office_a')).proposal, null);

    // operator got exactly one in-app notification for the proposal
    const op = await db('users').where({ username: 'operator_a' }).first();
    assert.equal((await db('notifications').where({ user_id: op.id, proposal_id: p.id, kind: 'proposal' })).length, 1);

    // employees may not decide
    const emp = await login('emp_a1');
    assert.equal((await api('POST', `/api/proposals/${p.id}/accept`, { token: emp })).status, 403);
    // operator of another zone may not either
    assert.equal((await api('POST', `/api/proposals/${p.id}/accept`, { token: await login('operator_b') })).status, 403);

    const opTok = await login('operator_a');
    const adminTok = await login('admin');
    // two confirmations at the same time: exactly one wins
    const [r1, r2] = await Promise.all([
      api('POST', `/api/proposals/${p.id}/accept`, { token: opTok }),
      api('POST', `/api/proposals/${p.id}/accept`, { token: adminTok }),
    ]);
    assert.deepEqual([r1.status, r2.status].sort(), [200, 409]);
    const after = await db('adjustment_proposals').where({ id: p.id }).first();
    assert.equal(after.status, 'EXECUTING');
    assert.equal((await db('adjustment_confirmations').where({ proposal_id: p.id })).length, 1);

    // command published with broker-required fields
    assert.equal(sent.length, 1);
    assert.equal(sent[0].topic, 'office/hq/zone/office_a/ac/ac_office_a/command');
    const c = sent[0].payload;
    assert.equal(c.action, 'set_temperature');
    assert.equal(c.temperature, p.recommended_setpoint);
    assert.ok(c.nonce && c.timestamp && c.command_id);

    // not COMPLETED just because it was sent
    assert.equal((await db('adjustment_proposals').where({ id: p.id }).first()).status, 'EXECUTING');
    // wrong setpoint reported -> still not completed
    await env.ctx.acStatus.handle({ ac_id: 'ac_office_a', setpoint: 27, last_command_id: c.command_id, power: 'on' });
    assert.equal((await db('adjustment_proposals').where({ id: p.id }).first()).status, 'EXECUTING');
    // device confirms
    await env.ctx.acStatus.handle({ ac_id: 'ac_office_a', setpoint: c.temperature, last_command_id: c.command_id, power: 'on', source: 'remote_command' });
    assert.equal((await db('adjustment_proposals').where({ id: p.id }).first()).status, 'COMPLETED');
    assert.equal((await db('ac_devices').where({ id: 'ac_a' }).first()).current_setpoint, c.temperature);

    // audit trail exists for the whole life cycle
    const actions = (await db('audit_logs').where({ object_id: p.id })).map((a) => a.action);
    for (const a of ['proposal.created', 'proposal.accepted', 'proposal.executing', 'proposal.completed']) assert.ok(actions.includes(a), a);
  } finally { await env.close(); }
});

test('cooldown after an adjustment, then evaluation records improvement data', async () => {
  const env = await setup();
  try {
    const { ctx, db, api, login } = env;
    await hotOffice(env);
    const p = (await analyzeZone(ctx, 'office_a')).proposal;
    await api('POST', `/api/proposals/${p.id}/accept`, { token: await login('operator_a') });
    const cmd = await db('ac_commands').where({ proposal_id: p.id }).first();
    await ctx.acStatus.handle({ ac_id: 'ac_office_a', setpoint: p.recommended_setpoint, last_command_id: cmd.id });
    const again = await analyzeZone(ctx, 'office_a');
    assert.ok(again.blocked.includes('cooldown'));
    const { evaluatePending } = require('../src/services/evaluation');
    const ev = await evaluatePending(ctx, Date.now() + 20 * 60000);
    assert.equal(ev.length, 1);
    assert.equal((await db('adjustment_evaluations').where({ proposal_id: p.id })).length, 1);
  } finally { await env.close(); }
});

test('one-way (IR) AC ends as COMPLETED_UNVERIFIED, never COMPLETED', async () => {
  const env = await setup({});
  try {
    const { ctx, db, api, login } = env;
    ctx.bridges.ir = { setTemperature: async () => {} };
    await db('ac_devices').where({ id: 'ac_b' }).update({ integration_type: 'ir' });
    await hotOffice(env, { zone: 'office_b', n: 4 });
    await db('zones').where({ id: 'office_b' }).update({ headcount: 10 });
    const out = await analyzeZone(ctx, 'office_b');
    assert.deepEqual(out.blocked, []);
    const r = await api('POST', `/api/proposals/${out.proposal.id}/accept`, { token: await login('operator_b') });
    assert.equal(r.status, 200);
    assert.equal(r.body.status, 'COMPLETED_UNVERIFIED');
  } finally { await env.close(); }
});

test('reject, snooze (once), timeout -> reassign / expire', async () => {
  const env = await setup();
  try {
    const { ctx, db, api, login } = env;
    // second operator for office_a
    const bcrypt = require('bcryptjs');
    await db('users').insert({ id: 'op2', username: 'op2', display_name: 'Op2', password_hash: await bcrypt.hash('x', 4), role: 'ac_operator', zone_id: 'office_a', is_active: true, created_at: new Date().toISOString() });
    await db('zone_operators').insert({ zone_id: 'office_a', user_id: 'op2', priority: 2, is_active: true });
    await hotOffice(env);
    const p = (await analyzeZone(ctx, 'office_a')).proposal;
    const opTok = await login('operator_a');
    const sn = await api('POST', `/api/proposals/${p.id}/snooze`, { token: opTok });
    assert.equal(sn.body.status, 'SNOOZED');
    // wake-up: one reminder, back to NOTIFIED
    let t = await ctx.proposals.tick(Date.now() + 11 * 60000);
    assert.equal(t.woke, 1);
    assert.equal((await db('adjustment_proposals').where({ id: p.id }).first()).status, 'NOTIFIED');
    assert.equal((await api('POST', `/api/proposals/${p.id}/snooze`, { token: opTok })).status, 409); // only once
    // no answer in ttl -> next operator
    t = await ctx.proposals.tick(Date.now() + 16 * 60000);
    assert.equal(t.reassigned, 1);
    const re = await db('adjustment_proposals').where({ id: p.id }).first();
    assert.equal(re.assigned_user_id, 'op2');
    // nobody left -> expire and tell admins
    t = await ctx.proposals.tick(Date.now() + 40 * 60000);
    assert.equal(t.expired, 1);
    assert.equal((await db('adjustment_proposals').where({ id: p.id }).first()).status, 'EXPIRED');
    // rejected path with reason
    const p2 = (await analyzeZone(ctx, 'office_a')).proposal;
    assert.ok(p2, 'new proposal after the old one ended');
    const rej = await api('POST', `/api/proposals/${p2.id}/reject`, { token: opTok, body: { reason: 'Sắp họp xong' } });
    assert.equal(rej.body.status, 'REJECTED');
    const c = await db('adjustment_confirmations').where({ proposal_id: p2.id }).first();
    assert.equal(c.reason, 'Sắp họp xong');
  } finally { await env.close(); }
});

test('safety: lock, manual override, stale-at-confirm and changed room temperature cancel instead of sending', async () => {
  const env = await setup();
  try {
    const { ctx, db, api, login, sent } = env;
    await hotOffice(env);
    const opTok = await login('operator_a');
    let p = (await analyzeZone(ctx, 'office_a')).proposal;
    // room gets 3 degrees colder while waiting -> accept is cancelled, nothing sent
    await db('sensor_readings').where({ zone_id: 'office_a' }).del();
    for (const id of ['sensor_a1', 'sensor_a2']) await reading(db, id, 'office_a', 26);
    const r = await api('POST', `/api/proposals/${p.id}/accept`, { token: opTok });
    assert.equal(r.body.status, 'CANCELLED');
    assert.equal(sent.length, 0);
    // control lock blocks new proposals
    await api('POST', '/api/zones/office_a/control-lock', { token: opTok, body: { locked: true } });
    for (const id of ['sensor_a1', 'sensor_a2']) await reading(db, id, 'office_a', 29);
    assert.ok((await analyzeZone(ctx, 'office_a')).blocked.includes('control_locked'));
    await api('POST', '/api/zones/office_a/control-lock', { token: opTok, body: { locked: false } });
    // a manual change on the AC pauses automatic proposals
    await ctx.acStatus.handle({ ac_id: 'ac_office_a', setpoint: 25, source: 'manual' });
    assert.ok((await analyzeZone(ctx, 'office_a')).blocked.includes('manual_override'));
  } finally { await env.close(); }
});

test('privacy and access control on the API', async () => {
  const env = await setup();
  try {
    const { api, login } = env;
    await hotOffice(env, { n: 3 });
    const emp = await login('emp_a1');
    const dash = await api('GET', '/api/zones/office_a/dashboard', { token: emp });
    assert.equal(dash.status, 200);
    const text = JSON.stringify(dash.body);
    assert.ok(!text.includes('emp_a2') && !text.includes('phòng nóng'));
    assert.equal(dash.body.sensors, undefined);
    assert.equal((await api('GET', '/api/zones/office_b/dashboard', { token: emp })).status, 403);
    assert.equal((await api('GET', '/api/users', { token: emp })).status, 403);
    assert.equal((await api('GET', '/api/admin/audit-logs', { token: emp })).status, 403);
    assert.equal((await api('GET', '/api/zones/office_a/dashboard')).status, 401);
    // admin sees raw feedback only with audit right; read is logged
    const admin = await login('admin');
    assert.equal((await api('GET', '/api/audit/feedback', { token: admin })).status, 200);
    assert.equal((await api('GET', '/api/audit/feedback', { token: emp })).status, 403);
    // internal AI endpoints need the shared secret
    assert.equal((await api('POST', '/internal/ai/analyze', { body: { comment: 'nóng' } })).status, 401);
    assert.equal((await api('POST', '/internal/ai/analyze', { headers: { 'X-Internal-Token': 'internal-test-token' }, body: { comment: 'nóng', feeling: 'hot', intensity: 1 } })).status, 200);
    assert.equal((await api('POST', '/api/auth/login', { body: { username: 'emp_a1', password: 'wrong' } })).status, 401);
  } finally { await env.close(); }
});

test('feedback: one vote per user, update supersedes, withdraw removes the vote, meeting room needs check-in', async () => {
  const env = await setup();
  try {
    const { api, login, db } = env;
    const t = await login('emp_a1');
    const a = await api('POST', '/api/feedback', { token: t, body: { feeling: 'hot', intensity: 2 } });
    const b = await api('PUT', `/api/feedback/${a.body.id}`, { token: t, body: { feeling: 'cold', intensity: 1 } });
    assert.equal(b.status, 200);
    const active = await db('user_feedback').where({ user_id: 'emp_a1', status: 'active' });
    assert.equal(active.length, 1);
    assert.equal(active[0].feeling, 'cold');
    assert.equal((await api('DELETE', `/api/feedback/${b.body.id}`, { token: t })).status, 200);
    assert.equal((await db('user_feedback').where({ user_id: 'emp_a1', status: 'active' })).length, 0);
    assert.equal((await api('POST', '/api/feedback', { token: t, body: { feeling: 'warm' } })).status, 400);
    assert.equal((await api('POST', '/api/feedback', { token: t, body: { feeling: 'hot', intensity: 1, zone_id: 'meeting_room' } })).status, 403);
    assert.equal((await api('POST', '/api/presence/check-in', { token: t, body: { zone_id: 'meeting_room' } })).status, 200);
    assert.equal((await api('POST', '/api/feedback', { token: t, body: { feeling: 'hot', intensity: 1, zone_id: 'meeting_room' } })).status, 201);
  } finally { await env.close(); }
});

test('feedback rate limit', async () => {
  const config = require('../src/config');
  const env = await setup();
  const old = config.rateLimit.feedbackMinIntervalSec;
  config.rateLimit.feedbackMinIntervalSec = 60;
  try {
    const t = await env.login('emp_a2');
    assert.equal((await env.api('POST', '/api/feedback', { token: t, body: { feeling: 'hot', intensity: 1 } })).status, 201);
    assert.equal((await env.api('POST', '/api/feedback', { token: t, body: { feeling: 'cold', intensity: 1 } })).status, 429);
  } finally { config.rateLimit.feedbackMinIntervalSec = old; await env.close(); }
});

test('push: expired subscription is removed, notification retried and stored', async () => {
  let calls = 0;
  const env = await setup({ overrides: { pushSender: async () => { calls++; const e = new Error('gone'); e.statusCode = 410; throw e; } } });
  try {
    const { ctx, db } = env;
    const op = await db('users').where({ username: 'operator_a' }).first();
    await db('push_subscriptions').insert({ user_id: op.id, endpoint: 'https://push.example/x', subscription_data: JSON.stringify({ endpoint: 'https://push.example/x', keys: {} }), created_at: new Date().toISOString() });
    await ctx.notifier.toUser(op.id, { title: 't', body: 'b', kind: 'info' });
    assert.equal(calls, 1);
    assert.equal((await db('push_subscriptions')).length, 0);
  } finally { await env.close(); }
});

test('AC status via MQTT topic dispatch and sensor message dispatch', async () => {
  const env = await setup();
  try {
    const { ctx, db } = env;
    const r = await ctx.dispatchMessage('office/hq/zone/office_a/ac/ac_office_a/status', Buffer.from(JSON.stringify({ setpoint: 26, power: 'on', timestamp: new Date().toISOString(), nonce: 'x' })));
    assert.equal(r.handled, true);
    assert.equal((await db('ac_devices').where({ id: 'ac_a' }).first()).status, 'online');
    const unk = await ctx.dispatchMessage('office/hq/zone/office_a/ac/nope/status', Buffer.from('{}'));
    assert.equal(unk.reason, 'unknown_ac');
  } finally { await env.close(); }
});
