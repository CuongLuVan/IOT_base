'use strict';
// describeStatus: both "va"/"co" wire forms and device detection by "se".
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { EventEmitter } = require('events');

const handlers = new EventEmitter();
const mqttFile = require.resolve(path.join(__dirname, '../server/services/mqtt/mqttService.js'));
require.cache[mqttFile] = { id: mqttFile, filename: mqttFile, loaded: true, exports: Object.assign(handlers, { subscribe: async () => {}, publish: async () => {}, connect: async () => {} }) };
const status = require('../server/services/mqtt/deviceStatusService.js');

async function feed(topic, data) {
  await status.watch(topic).catch(() => {});
  handlers.emit('message', { topic, payload: JSON.stringify(data), time: Date.now() });
  return status.getStatus(topic);
}

test('ESP32 dust, compact form', async () => {
  const s = await feed('pub_c/d1', { se: 2, va: '5012,2750,42,18,25,9,1', co: '1,0,0,12', ip: '192.168.1.5' });
  assert.equal(s.model, 'DeviceIOT');
  assert.equal(s.channels, 2);
  assert.equal(s.port, 1);
  assert.deepEqual(s.sensors.map((x) => x.label), ['Độ ẩm', 'Nhiệt độ', 'Bụi', 'PM2.5', 'PM10', 'PM1']);
  assert.equal(s.sensors[1].value, 27.5);
});

test('ESP32 people counter, object form (ENABLE_COMPRESS_JSON 0)', async () => {
  const s = await feed('pub_c/d2', { se: 3, va: { humi: 60, temp: 26.4, distance: 800, count: 9, status: 0 }, co: { port: 2, click: 1, button: 0, count: 4 } });
  assert.equal(s.model, 'DeviceIOT');
  assert.equal(s.port, 2);
  assert.equal(s.buttonClick, 1);
  assert.deepEqual(s.sensors.map((x) => [x.label, x.value]), [['Độ ẩm', 60], ['Nhiệt độ', 26.4], ['Khoảng cách', 800], ['Lượt qua', 9]]);
});

test('ESP8266, 3 values', async () => {
  const s = await feed('pub_c/d3', { se: 2, va: '5500,2810,512', co: '0,0,0,0', dht_valid: true });
  assert.equal(s.model, 'DeviceIOT8266');
  assert.equal(s.channels, 1);
  assert.deepEqual(s.sensors.map((x) => x.value), [55, 28.1, 512]);
});
