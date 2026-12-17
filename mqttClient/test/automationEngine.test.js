'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { AutomationEngine, validateDefinition, ValidationError, localClock } = require('../app/context/automationEngine.js');

// 2026-12-14 is a Monday. 08:00 in Asia/Ho_Chi_Minh = 01:00 UTC.
const MONDAY_0800 = Date.UTC(2026, 11, 14, 1, 0, 0);

function rig(options = {}) {
  let now = MONDAY_0800;
  const sent = [];
  const runs = [];
  const engine = new AutomationEngine({
    send: async (device, command) => { sent.push({ device, command }); },
    onRunFinished: (r) => runs.push(r),
    now: () => now,
    options: { timeoutS: 10, retry: 1, ...options },
  });
  const advance = (ms) => { now += ms; engine.tick(); };
  // Device reports; "apply" makes the last command to it take effect first.
  const report = (device, status) => engine.handleStatus(device, status);
  return { engine, sent, runs, advance, report, at: () => now };
}

const devices = new Set([1, 2, 3]);
const auto = (over) => Object.assign({ id: 1, owner: 'customer_1' }, validateDefinition(Object.assign({
  name: 'Nóng thì bật quạt', kind: 'automation', match: 'all', cooldownS: 60,
  conditions: [{ type: 'sensor', device: 1, sensor: 2, op: '>', value: 3000 }],
  actions: [{ type: 'device', device: 2, value: 1, mask: 1 }],
}, over), devices));

test('validate: rejects foreign devices, empty actions, scenes with conditions, bad time', () => {
  assert.throws(() => validateDefinition({ name: 'x', conditions: [{ type: 'port', device: 9, mask: 1, op: 'all_on' }], actions: [{ type: 'device', device: 1, value: 1 }] }, devices), ValidationError);
  assert.throws(() => validateDefinition({ name: 'x', conditions: [{ type: 'time', from: '08:00', to: '17:00' }], actions: [{ type: 'delay', seconds: 3 }] }, devices), /hành động điều khiển/);
  assert.throws(() => validateDefinition({ name: 'x', kind: 'scene', conditions: [{ type: 'at', time: '07:00' }], actions: [{ type: 'device', device: 1, value: 1 }] }, devices), /Scene/);
  assert.throws(() => validateDefinition({ name: 'x', conditions: [{ type: 'time', from: '25:00', to: '17:00' }], actions: [{ type: 'device', device: 1, value: 1 }] }, devices), /HH:MM/);
  const ok = validateDefinition({ name: ' Sáng ', kind: 'scene', actions: [{ type: 'device', device: 1, value: 3 }, { type: 'delay', seconds: 5 }, { type: 'device', device: 2, value: 0, mask: 2 }] }, devices);
  assert.equal(ok.name, 'Sáng');
  assert.equal(ok.actions.length, 3);
});

test('local clock in Asia/Ho_Chi_Minh', () => {
  assert.deepEqual(localClock(MONDAY_0800, 'Asia/Ho_Chi_Minh'), { day: 1, minute: 480 });
});

test('rising edge fires once, confirmation ends the run, cooldown blocks a quick re-trigger', () => {
  const { engine, sent, runs, advance, report } = rig();
  engine.setAutomations([auto()]);
  report(2, { port: 0 });
  report(1, { sensors: [5000, 2900] });   // first value only recorded
  report(1, { sensors: [5000, 3100] });   // false -> true
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0], { device: 2, command: { com: 1, value: 1, mask: 1 } });
  report(1, { sensors: [5000, 3200] });   // still true: no new edge
  assert.equal(sent.length, 1);
  advance(1000);
  report(2, { port: 1 });                 // target confirms
  assert.equal(runs.length, 1);
  assert.equal(runs[0].outcome, 'ok');
  assert.equal(runs[0].steps[0].attempts, 1);
  // drops and rises again inside the cooldown: waits, then fires after cooldown
  report(2, { port: 0 });
  report(1, { sensors: [5000, 2800] });
  report(1, { sensors: [5000, 3100] });
  assert.equal(sent.length, 1);
  advance(60000);
  report(2, { port: 0 });
  assert.equal(sent.length, 2);
});

test('startup load does not fire on an already-true condition', () => {
  const { engine, sent, report } = rig();
  engine.setAutomations([auto()]);
  report(2, { port: 0 });
  report(1, { sensors: [0, 3500] });
  assert.equal(sent.length, 0);
});

test('AND / OR with a time window', () => {
  const window = { type: 'time', from: '07:00', to: '09:00', days: [1, 2, 3, 4, 5] };
  const sensor = { type: 'sensor', device: 1, sensor: 2, op: '>', value: 3000 };
  // AND: inside the window and hot
  let r = rig();
  r.engine.setAutomations([auto({ conditions: [window, sensor] })]);
  r.report(2, { port: 0 });
  r.report(1, { sensors: [0, 2000] });
  r.report(1, { sensors: [0, 3100] });
  assert.equal(r.sent.length, 1);
  // AND outside the window (Monday 10:00): nothing
  r = rig();
  r.engine.setAutomations([auto({ conditions: [window, sensor] })]);
  r.advance(2 * 3600 * 1000);
  r.report(2, { port: 0 });
  r.report(1, { sensors: [0, 2000] });
  r.report(1, { sensors: [0, 3100] });
  assert.equal(r.sent.length, 0);
  // OR at 10:00: the sensor alone is enough
  r = rig();
  r.engine.setAutomations([auto({ match: 'any', conditions: [window, sensor] })]);
  r.advance(2 * 3600 * 1000);
  r.report(2, { port: 0 });
  r.report(1, { sensors: [0, 2000] });
  r.report(1, { sensors: [0, 3100] });
  assert.equal(r.sent.length, 1);
});

test('"at" trigger fires once at the minute', () => {
  const r = rig();
  r.engine.setAutomations([auto({ conditions: [{ type: 'at', time: '08:01' }] })]);
  r.report(2, { port: 0 });
  r.advance(30000);          // 08:00:30 false
  assert.equal(r.sent.length, 0);
  r.advance(40000);          // 08:01:10 true -> fire
  assert.equal(r.sent.length, 1);
  r.report(2, { port: 1 });
  r.advance(20000);          // still 08:01: no second run
  r.report(2, { port: 0 });
  assert.equal(r.sent.length, 1);
});

test('forS: the threshold must hold continuously', () => {
  const r = rig();
  r.engine.setAutomations([auto({ conditions: [{ type: 'sensor', device: 1, sensor: 2, op: '>', value: 3000, forS: 30 }] })]);
  r.report(2, { port: 0 });
  r.report(1, { sensors: [0, 2000] });
  r.report(1, { sensors: [0, 3100] });
  r.advance(20000); r.report(1, { sensors: [0, 2900] });   // dropped: restarts
  r.advance(1000); r.report(1, { sensors: [0, 3100] });
  r.advance(20000); r.report(1, { sensors: [0, 3100] }); r.report(2, { port: 0 });
  assert.equal(r.sent.length, 0);
  r.advance(11000); r.report(1, { sensors: [0, 3100] });
  assert.equal(r.sent.length, 1);
});

test('scene: sequential steps with delay, already-in-state step not sent, retry then partial', () => {
  const r = rig();
  const scene = Object.assign({ id: 5, owner: 'customer_1' }, validateDefinition({
    name: 'Ra về', kind: 'scene',
    actions: [{ type: 'device', device: 1, value: 0 }, { type: 'delay', seconds: 5 }, { type: 'device', device: 2, value: 0, mask: 1 }, { type: 'device', device: 3, value: 2, mask: 2 }],
  }, devices));
  r.engine.setAutomations([scene]);
  r.report(1, { port: 3 }); r.report(2, { port: 0 }); r.report(3, { port: 0 });
  r.engine.run(5, { by: 7 });
  assert.equal(r.sent.length, 1);
  assert.throws(() => r.engine.run(5), /Đang chạy/);
  r.advance(500); r.report(1, { port: 0 });     // step 1 ok
  r.advance(4000); assert.equal(r.sent.length, 1); // still in delay
  r.advance(1500);                                  // delay over; device 2 already off -> skip send; device 3 sent
  assert.equal(r.sent.length, 2);
  assert.equal(r.sent[1].device, 3);
  r.advance(10000); r.report(3, { port: 0 });   // timeout -> resend
  assert.equal(r.sent.length, 3);
  r.advance(10000); r.report(3, { port: 0 });   // second timeout, retry 1 exhausted
  const rec = r.runs.find((x) => x.automationId === 5);
  assert.equal(rec.outcome, 'partial');
  assert.equal(rec.trigger, 'manual');
  assert.equal(rec.by, 7);
  assert.deepEqual(rec.steps.map((s) => s.outcome), ['ok', 'ok', 'ok', 'failed']);
  assert.equal(rec.steps[3].attempts, 2);
});

test('manual hold skips the step for automations but not for scenes; offline target fails after timeout', () => {
  const r = rig();
  r.engine.setAutomations([auto()]);
  r.report(2, { port: 0, button: 0 });
  r.report(2, { port: 0, button: 1 });        // button pressed -> manual
  r.report(1, { sensors: [0, 2000] });
  r.report(1, { sensors: [0, 3100] });
  assert.equal(r.sent.length, 0);
  assert.equal(r.runs[0].steps[0].outcome, 'skipped');

  const r2 = rig();
  r2.engine.setAutomations([auto({ conditions: [{ type: 'sensor', device: 1, sensor: 2, op: '>', value: 3000 }] })]);
  r2.report(1, { sensors: [0, 2000] });
  r2.report(1, { sensors: [0, 3100] });       // device 2 never reported -> offline
  r2.advance(11000);
  assert.equal(r2.runs[0].outcome, 'failed');
  assert.equal(r2.runs[0].steps[0].note, 'thiết bị offline');
});

test('a new trigger while running is skipped and recorded; wrong password fails the step', () => {
  const r = rig();
  r.engine.setAutomations([auto({ cooldownS: 0, conditions: [{ type: 'sensor', device: 1, sensor: 2, op: '>', value: 3000 }] })]);
  r.report(2, { port: 0 });
  r.report(1, { sensors: [0, 2000] });
  r.report(1, { sensors: [0, 3100] });
  r.report(1, { sensors: [0, 2000] });
  r.report(1, { sensors: [0, 3100] });
  assert.equal(r.runs[0].outcome, 'skipped');
  r.engine.handleRejected(2, 'sai mật khẩu');
  assert.equal(r.runs[1].outcome, 'failed');
  assert.equal(r.runs[1].steps[0].note, 'sai mật khẩu');
});
