'use strict';
// parseStatus of contextService.js with its SQL / broker modules stubbed.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

function stub(rel, exportsValue) {
  const file = require.resolve(path.join(__dirname, '..', rel));
  require.cache[file] = { id: file, filename: file, loaded: true, exports: exportsValue };
}
stub('config/knex.js', {});
stub('app/context/brokerClient.js', { on() {}, connect() {}, publish: async () => {}, subscribe() {}, isConnected: () => false, isOwnMessage: () => false });
const { parseStatus } = require('../app/context/contextService.js');

test('compact form (ENABLE_COMPRESS_JSON 1)', () => {
  assert.deepEqual(parseStatus({ se: 3, va: '6000,2600,1234,17,0', co: '1,0,0,12' }), { port: 1, button: 0, sensors: [6000, 2600, 1234, 17, 0] });
});

test('object form (ENABLE_COMPRESS_JSON 0) keeps context units (humidity / temperature x100)', () => {
  const s = parseStatus({ se: 3, va: { humi: 60, temp: 26.04, distance: 1234, count: 17, status: 0 }, co: { port: 2, click: 1, button: 0, count: 3 } });
  assert.deepEqual(s, { port: 2, button: 1, sensors: [6000, 2604, 1234, 17, 0] });
});
