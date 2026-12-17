'use strict';
// Item 8: Home Assistant MQTT Discovery mapping and bridge (no broker, no HA instance:
// a real Home Assistant must still be connected to confirm entities appear and switch).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ha = require('../server/services/integrations/homeAssistant.js');
const { createHaBridge } = require('../server/services/integrations/haBridge.js');
const brokerFiles = require('../server/services/brokerFiles.js');

const silent = { warn() {}, info() {}, error() {} };
const dev = (over = {}) => Object.assign({ mqtt_microservice_id: 1, mqtt_id: 'dev1', mqtt_pub: 'pub_c/dev1', mqtt_sub: 'sub_c/dev1', mqtt_pass: 'secret', content: 'Phòng khách', role: 'owner' }, over);

test('discovery: switches per channel, sensors per service, ids and command template', () => {
  const list = ha.buildDiscovery(dev(), { channels: 2, serviceName: 'dust', model: 'DeviceIOT' });
  const topics = list.map((d) => d.topic);
  assert.ok(topics.includes('homeassistant/switch/iot_dev1/p1/config'));
  assert.ok(topics.includes('homeassistant/switch/iot_dev1/p2/config'));
  assert.ok(topics.includes('homeassistant/sensor/iot_dev1/pm25/config'));
  assert.ok(!topics.some((t) => t.includes('/power/')));
  const sw = list.find((d) => d.topic.endsWith('/p2/config')).payload;
  assert.equal(sw.command_topic, 'iot/ha/iot_dev1/set/p2');
  assert.match(sw.value_template, /\/\/ 2\)/);
  assert.match(sw.command_template, /timestamp/);
  assert.match(sw.command_template, /nonce/);
  assert.equal(sw.device.identifiers[0], 'iot_dev1');
  assert.ok(!JSON.stringify(list).includes('secret'));             // device password never leaves
  const power = ha.buildDiscovery(dev(), { channels: 1, serviceName: 'basic', hasPower: true });
  assert.ok(power.some((d) => d.topic === 'homeassistant/sensor/iot_dev1/energy/config' && d.payload.state_class === 'total_increasing'));
  assert.deepEqual(ha.buildDiscovery(dev({ mqtt_id: '' }), { channels: 1 }), []);
});

test('commands: topic / payload validation and firmware command', () => {
  assert.deepEqual(ha.parseCommand('iot/ha/iot_dev1/set/p2', '{"state":"ON","timestamp":1,"nonce":"x"}'), { node: 'iot_dev1', channel: 2, on: true });
  assert.deepEqual(ha.parseCommand('iot/ha/iot_dev1/set/p1', 'off'), { node: 'iot_dev1', channel: 1, on: false });
  assert.equal(ha.parseCommand('iot/ha/iot_dev1/set/p9', 'ON'), null);
  assert.equal(ha.parseCommand('iot/ha/iot_dev1/set/p1', 'TOGGLE'), null);
  assert.equal(ha.parseCommand('pub_c/dev1', 'ON'), null);
  assert.deepEqual(ha.deviceCommand(2, true), { com: 1, value: 2, mask: 2 });
  assert.deepEqual(ha.deviceCommand(1, false), { com: 1, value: 0, mask: 1 });
});

function harness(rows) {
  const published = [];
  const commands = [];
  let clock = 1_000_000;
  const bridge = createHaBridge({
    listDevices: async () => rows,
    publish: async (topic, payload, o) => { published.push({ topic, payload, retain: o.retain }); },
    subscribe: async () => null,
    sendCommand: async (d, c) => { commands.push({ d: d.mqtt_id, c }); },
    requestStatus: async () => undefined,
    now: () => clock,
    log: silent,
  });
  return { bridge, published, commands, advance: (ms) => { clock += ms; } };
}

test('bridge: status -> discovery + state, command -> device, offline, removal', async () => {
  const rows = [dev(), dev({ mqtt_microservice_id: 2, mqtt_id: 'dev2', mqtt_pub: 'pub_c/dev2', mqtt_sub: 'sub_c/dev2', role: 'view' })];
  const h = harness(rows);
  await h.bridge.refresh();
  // before any status: only "offline" availability, no discovery
  assert.deepEqual(h.published.map((p) => [p.topic, JSON.parse(p.payload).state]), [['iot/ha/iot_dev1/availability', 'offline'], ['iot/ha/iot_dev2/availability', 'offline']]);

  assert.equal(await h.bridge.onMessage('pub_c/dev1', JSON.stringify({ se: 2, va: '5012,2750,40,12,20,8,0', co: '3,0,0,9' })), 'state');
  const state = JSON.parse(h.published.filter((p) => p.topic === 'iot/ha/iot_dev1/state').pop().payload);
  assert.deepEqual(state, { port: 3, temperature: 27.5, humidity: 50.12, aqi: 40, pm25: 12, pm10: 20, pm1: 8 });
  assert.ok(h.published.some((p) => p.topic === 'homeassistant/switch/iot_dev1/p2/config' && p.retain));
  assert.ok(h.published.some((p) => p.topic === 'iot/ha/iot_dev1/availability' && JSON.parse(p.payload).state === 'online'));

  assert.equal(await h.bridge.onMessage('iot/ha/iot_dev1/set/p2', '{"state":"OFF"}'), 'sent');
  assert.deepEqual(h.commands[0], { d: 'dev1', c: { com: 1, value: 0, mask: 2 } });
  assert.equal(await h.bridge.onMessage('iot/ha/iot_dev1/set/p5', 'ON'), 'bad_channel');
  assert.equal(await h.bridge.onMessage('iot/ha/iot_nope/set/p1', 'ON'), 'unknown_device');

  // view role: sensors only, commands refused
  await h.bridge.onMessage('pub_c/dev2', JSON.stringify({ se: 2, va: '5000,2600,123', co: '1,0,0,1' }));
  assert.ok(!h.published.some((p) => p.topic.startsWith('homeassistant/switch/iot_dev2/')));
  assert.ok(h.published.some((p) => p.topic === 'homeassistant/sensor/iot_dev2/temperature/config'));
  assert.equal(await h.bridge.onMessage('iot/ha/iot_dev2/set/p1', 'ON'), 'forbidden');

  // power data adds energy entities once
  await h.bridge.onMessage('pub_c/dev1', JSON.stringify({ pw: { v: 230, a: 1, w: 220, kwh: 3.5 } }));
  assert.ok(h.published.some((p) => p.topic === 'homeassistant/sensor/iot_dev1/energy/config'));
  assert.equal(JSON.parse(h.published.filter((p) => p.topic === 'iot/ha/iot_dev1/state').pop().payload).energy, 3.5);

  // HA restart: discovery republished
  const before = h.published.length;
  assert.equal(await h.bridge.onMessage('homeassistant/status', 'online'), 'ha_status');
  assert.ok(h.published.length > before);

  // no status for 3 min -> offline
  h.advance(181000);
  await h.bridge.tick();
  assert.equal(JSON.parse(h.published.filter((p) => p.topic === 'iot/ha/iot_dev1/availability').pop().payload).state, 'offline');

  // share revoked -> entities removed (empty retained config)
  rows.splice(1, 1);
  await h.bridge.refresh();
  assert.ok(h.published.some((p) => p.topic === 'homeassistant/sensor/iot_dev2/temperature/config' && p.payload === '' && p.retain));
  assert.equal(await h.bridge.onMessage('pub_c/dev2', JSON.stringify({ se: 2, va: '1,2,3', co: '0,0,0,0' })), null);
});

test('ensureAclTopics extends the effective rule instead of adding a hiding one', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'broker-'));
  fs.writeFileSync(path.join(dir, 'mqtt_acl.json'), JSON.stringify({ rules: [{ clientId: 'web_manager', publish: ['sub_c/+'], subscribe: ['pub_c/+'] }] }));
  const topics = ha.aclTopics();
  assert.equal(brokerFiles.ensureAclTopics(dir, 'web_manager', topics.bridge, 'x'), 4);
  assert.equal(brokerFiles.ensureAclTopics(dir, 'web_manager', topics.bridge, 'x'), 0);
  brokerFiles.ensureAclTopics(dir, 'home_assistant', topics.homeAssistant, 'web_manager/home_assistant');
  const acl = JSON.parse(fs.readFileSync(path.join(dir, 'mqtt_acl.json'), 'utf8'));
  assert.equal(acl.rules.length, 2);
  assert.deepEqual(acl.rules[0].publish, ['sub_c/+', 'homeassistant/#', 'iot/ha/#']);
  assert.deepEqual(acl.rules[1].subscribe, ['homeassistant/#', 'iot/ha/#']);
});
