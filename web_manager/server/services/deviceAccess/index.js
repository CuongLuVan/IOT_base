'use strict';
const knex = require('../../config/knex.js');
const brokerFiles = require('../brokerFiles.js');
const policy = require('./policy.js');
const deviceStatus = require('../mqtt/deviceStatusService.js');
const deviceSchedule = require('../mqtt/deviceScheduleService.js');
const { createDeviceAccessService } = require('./deviceAccessService.js');

// Ownership proof: the device itself must answer {"com":2,"pa":<password>} on its
// publish topic (8 s, deviceScheduleService). Wrong password -> 403, no reply -> 504.
async function verifyDevice(device) {
  await deviceStatus.ensureConnected();
  const watchError = await deviceStatus.watch(device.mqtt_pub);
  if (watchError) {
    const error = new Error('MQTT: ' + watchError);
    error.status = 503;
    throw error;
  }
  return deviceSchedule.request(device, { com: 2 }, (data) => data.rc === 2 && (data.va !== undefined || data.co !== undefined));
}

// MQTT_CERTS unset (no broker on this host): sharing still works in the database
// and the result reports broker.synced = false; POST /api/device-access/broker-sync retries.
function syncBroker(account, rule) {
  return brokerFiles.syncAccountRule(brokerFiles.brokerDirFromEnv(), policy.accountClientId(account), account, rule);
}

let assignRoom = null;
function setRoomAssigner(fn) { assignRoom = fn; }

const service = createDeviceAccessService({
  db: knex,
  verifyDevice,
  syncBroker,
  assignRoom: (deviceId, roomId, account) => (assignRoom ? assignRoom(deviceId, roomId, account) : Promise.reject(new Error('room assignment unavailable'))),
});

module.exports = Object.assign(service, { setRoomAssigner, policy });
