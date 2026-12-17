'use strict';
// Item 1: DeviceIOT se/va/co ingest and the IR air-conditioner bridge (com 16).
const { setup, reading } = require('./helpers');
const test = require('node:test');
const assert = require('node:assert/strict');
const { decodeFirmwareStatus, isEncryptedEnvelope } = require('../src/lib/firmwarePayload');
const { buildIrCommand } = require('../src/services/irBridge');
const { analyzeZone } = require('../src/services/analysis');
const { handleSensorMessage } = require('../src/services/ingest');

test('firmware payload: compact dust, compact counter, object form, ESP8266, invalid DHT', () => {
  const dust = decodeFirmwareStatus({ se: 2, va: '5012,2750,42,18,25,9,1', co: '1,0,0,12' });
  assert.equal(dust.serviceName, 'dust');
  assert.equal(dust.metrics.humidity, 50.12);
  assert.equal(dust.metrics.temperature, 27.5);
  assert.deepEqual([dust.metrics.aqi, dust.metrics.pm25, dust.metrics.pm10, dust.metrics.pm1], [42, 18, 25, 9]);
  assert.equal(dust.device.port, 1);
  assert.equal(dust.device.count, 12);

  const counter = decodeFirmwareStatus({ se: 3, va: '6000,2600,1234,17,0', co: '0,0,0,3', ip: '192.168.1.9' });
  assert.equal(counter.metrics.distance, 1234);
  assert.equal(counter.metrics.peopleCount, 17);
  assert.equal(counter.ip, '192.168.1.9');

  const obj = decodeFirmwareStatus({ se: 3, va: { humi: 60, temp: 26, distance: 900, count: 4, status: 0 }, co: { port: 2, click: 0, button: 0, count: 1 } });
  assert.equal(obj.metrics.temperature, 26);
  assert.equal(obj.metrics.peopleCount, 4);
  assert.equal(obj.device.port, 2);

  const esp8266 = decodeFirmwareStatus({ se: 2, va: '5500,2810,512', co: '0,0,0,0', dht_valid: true });
  assert.equal(esp8266.metrics.temperature, 28.1);
  assert.equal(esp8266.metrics.aqi, null);
  const badDht = decodeFirmwareStatus({ se: 2, va: '0,0,512', co: '0,0,0,0', dht_valid: false });
  assert.equal(badDht.metrics.temperature, null);

  assert.equal(decodeFirmwareStatus({ rc: 1, rs: 0 }), null);
  assert.ok(isEncryptedEnvelope({ com: 1, value: 'abcd' }));
});

test('ingest: firmware status on pub_c is stored with dust / counter metrics; replies and Ascon are not readings', async () => {
  const env = await setup();
  try {
    const { ctx, db } = env;
    const ts = Date.now();
    const r = await handleSensorMessage(ctx, 'pub_c/sp001data1', Buffer.from(JSON.stringify({ se: 2, va: '5012,2750,42,18,25,9,1', co: '1,0,0,12', ip: '10.0.0.5', timestamp: ts, nonce: 'aa11' })));
    assert.equal(r.accepted, true);
    assert.equal(r.quality, 'good');
    const row = await db('sensor_readings').where({ sensor_id: 'sensor_a1' }).first();
    assert.equal(row.temperature, 27.5);
    assert.equal(row.humidity, 50.12);
    assert.equal(row.pm25, 18);
    assert.equal(row.aqi, 42);
    assert.equal(row.output_state, 1);
    assert.equal(row.service_type, 2);
    const s = await db('sensors').where({ id: 'sensor_a1' }).first();
    assert.equal(s.last_ip, '10.0.0.5');
    assert.equal(s.service_type, 2);
    // same nonce again: duplicate
    const dup = await handleSensorMessage(ctx, 'pub_c/sp001data1', Buffer.from(JSON.stringify({ se: 2, va: '5012,2750,42,18,25,9,1', co: '1,0,0,12', timestamp: ts, nonce: 'aa11' })));
    assert.equal(dup.reason, 'duplicate');
    // object form, people counter
    const c = await handleSensorMessage(ctx, 'pub_c/sp002data2', Buffer.from(JSON.stringify({ se: 3, va: { humi: 61, temp: 26.4, distance: 800, count: 9, status: 0 }, co: { port: 0, click: 0, button: 0, count: 0 }, timestamp: ts, nonce: 'bb22' })));
    assert.equal(c.accepted, true);
    assert.equal((await db('sensor_readings').where({ sensor_id: 'sensor_a2' }).first()).people_count, 9);

    assert.equal((await handleSensorMessage(ctx, 'pub_c/sp001data1', Buffer.from('{"rc":1,"rs":0}'))).reason, 'not_telemetry');
    assert.equal((await handleSensorMessage(ctx, 'pub_c/sp001data1', Buffer.from('{"com":1,"value":"00ff"}'))).reason, 'encrypted_payload');
    // without timestamp (replay protection off on the device): stored, never used for decisions
    const noTs = await handleSensorMessage(ctx, 'pub_c/sp003data3', Buffer.from(JSON.stringify({ se: 2, va: '5000,2700,1,1,1,1,0', co: '0,0,0,0' })));
    assert.equal(noTs.quality, 'invalid');
  } finally { await env.close(); }
});

test('IR command: protocol / mode / fan / temperature validation', () => {
  const d = { ir_protocol: 'daikin', default_mode: 'cool', default_fan: 'auto' };
  assert.deepEqual(buildIrCommand(d, { temperature: 25.6 }, 7), { com: 16, pr: 'DAIKIN', pw: 1, mo: 2, tp: 26, fn: 0, cid: 7 });
  assert.equal(buildIrCommand({ ...d, ir_model: 3 }, { temperature: 24 }, 1).md, 3);
  assert.throws(() => buildIrCommand(d, { temperature: 40 }, 1), /invalid_ir_temperature/);
  assert.throws(() => buildIrCommand({}, { temperature: 24 }, 1), /ir_protocol_not_configured/);
  assert.throws(() => buildIrCommand({ ...d, default_mode: 'turbo' }, { temperature: 24 }, 1), /invalid_ir_mode/);
});

async function irZone(env) {
  const { ctx, db, login, api } = env;
  await db('ac_devices').where({ id: 'ac_b' }).update({ integration_type: 'ir', supports_feedback: false, ir_protocol: 'DAIKIN', bridge_client_id: 'irbridge01', command_password: 'devpass', default_mode: 'cool', default_fan: 'auto' });
  const sensors = await db('sensors').where({ zone_id: 'office_b' });
  for (const s of sensors) await reading(db, s.id, 'office_b', 29);
  for (let i = 1; i <= 4; i++) {
    const t = await login(`emp_b${i}`);
    await api('POST', '/api/feedback', { token: t, body: { feeling: 'hot', intensity: 1 } });
  }
  await db('zones').where({ id: 'office_b' }).update({ headcount: 10 });
  const out = await analyzeZone(ctx, 'office_b');
  assert.deepEqual(out.blocked, []);
  const r = await api('POST', `/api/proposals/${out.proposal.id}/accept`, { token: await login('operator_b') });
  assert.equal(r.status, 200);
  return r.body;
}

test('IR bridge: accept -> com 16 to sub_c/{bridge} -> ack -> COMPLETED_UNVERIFIED (never COMPLETED)', async () => {
  const env = await setup();
  try {
    const { ctx, db, sent } = env;
    const p = await irZone(env);
    assert.equal(p.status, 'EXECUTING', 'waits for the bridge ack');
    const msg = sent.find((m) => m.topic === 'sub_c/irbridge01');
    assert.ok(msg, 'published to the bridge');
    assert.equal(msg.payload.com, 16);
    assert.equal(msg.payload.pr, 'DAIKIN');
    assert.equal(msg.payload.pa, 'devpass');
    assert.ok(msg.payload.nonce && msg.payload.timestamp);
    const cmd = await db('ac_commands').where({ proposal_id: p.id }).first();
    assert.equal(cmd.status, 'SENT');
    assert.ok(!cmd.command_payload.includes('devpass'), 'device password is not stored');

    // ack of an unknown cid is ignored, the right one completes
    assert.equal((await ctx.dispatchMessage('pub_c/irbridge01', Buffer.from(JSON.stringify({ rc: 16, rs: 0, cid: 1 })))).reason, 'unknown_ir_command');
    const ack = await ctx.dispatchMessage('pub_c/irbridge01', Buffer.from(JSON.stringify({ rc: 16, rs: 0, cid: msg.payload.cid })));
    assert.equal(ack.reason, 'ir_ack');
    assert.equal((await db('adjustment_proposals').where({ id: p.id }).first()).status, 'COMPLETED_UNVERIFIED');
    assert.equal((await db('ac_commands').where({ id: cmd.id }).first()).status, 'SENT_UNVERIFIED');
    assert.equal((await db('ac_devices').where({ id: 'ac_b' }).first()).current_setpoint, msg.payload.tp);
    // a second (late) ack changes nothing
    assert.equal((await ctx.dispatchMessage('pub_c/irbridge01', Buffer.from(JSON.stringify({ rc: 16, rs: 0, cid: msg.payload.cid })))).reason, 'ir_ack_late');
  } finally { await env.close(); }
});

test('IR bridge: wrong device password -> FAILED; no ack -> one resend with new cid, then FAILED', async () => {
  let env = await setup();
  try {
    const { ctx, db, sent } = env;
    const p = await irZone(env);
    const msg = sent.find((m) => m.topic === 'sub_c/irbridge01');
    const nack = await ctx.dispatchMessage('pub_c/irbridge01', Buffer.from(JSON.stringify({ rc: 16, rs: 6, cid: msg.payload.cid })));
    assert.equal(nack.error, 'wrong_device_password');
    const pr = await db('adjustment_proposals').where({ id: p.id }).first();
    assert.equal(pr.status, 'FAILED');
  } finally { await env.close(); }

  env = await setup();
  try {
    const { ctx, db, sent } = env;
    const p = await irZone(env);
    const first = sent.filter((m) => m.topic === 'sub_c/irbridge01');
    assert.equal(first.length, 1);
    let t = await ctx.proposals.tick(Date.now() + 61000);
    assert.equal(t.resent, 1);
    const all = sent.filter((m) => m.topic === 'sub_c/irbridge01');
    assert.equal(all.length, 2);
    assert.notEqual(all[0].payload.cid, all[1].payload.cid);
    assert.notEqual(all[0].payload.nonce, all[1].payload.nonce);
    // the ack of the first attempt no longer matches
    assert.equal((await ctx.dispatchMessage('pub_c/irbridge01', Buffer.from(JSON.stringify({ rc: 16, rs: 0, cid: all[0].payload.cid })))).reason, 'unknown_ir_command');
    t = await ctx.proposals.tick(Date.now() + 130000);
    assert.equal(t.failed, 1);
    assert.equal((await db('adjustment_proposals').where({ id: p.id }).first()).status, 'FAILED');
    assert.equal((await db('ac_commands').where({ proposal_id: p.id }).first()).attempts, 2);
  } finally { await env.close(); }
});

test('admin: IR device needs protocol + bridge; password is write-only', async () => {
  const env = await setup();
  try {
    const { api, login } = env;
    const tok = await login('admin');
    const bad = await api('POST', '/api/admin/ac-devices', { token: tok, body: { device_id: 'ac_x', zone_id: 'office_a', integration_type: 'ir' } });
    assert.equal(bad.status, 400);
    const ok = await api('POST', '/api/admin/ac-devices', { token: tok, body: { device_id: 'ac_x', zone_id: 'office_a', integration_type: 'ir', ir_protocol: 'MITSUBISHI_AC', bridge_client_id: 'irb2', command_password: 'secret' } });
    assert.equal(ok.status, 201);
    assert.equal(ok.body.command_password, undefined);
    assert.equal(ok.body.has_command_password, true);
    assert.equal(ok.body.supports_feedback, 0);
  } finally { await env.close(); }
});
