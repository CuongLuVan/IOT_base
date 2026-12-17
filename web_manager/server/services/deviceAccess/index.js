'use strict';
const knex = require('../../config/knex.js');
const provisioning = require('../mqttProvisioning/index.js');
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

// Account ACL rules carry this source on the broker; a rule of another source
// for the same clientId (device / service) is never overwritten.
const ACCOUNT_RULE_SOURCE = 'web_manager/device_access';

// Broker Registry API (HTTPS + mTLS); web_manager never writes broker files.
// Registry unreachable / not configured: sharing still works in the database and
// the result reports broker.synced = false; POST /api/device-access/broker-sync retries.
async function syncBroker(account, rule) {
  const result = await provisioning.broker().updateAcl(policy.accountClientId(account), {
    publish: rule.publish, subscribe: rule.subscribe, mode: 'replace',
    source: ACCOUNT_RULE_SOURCE, ownedSource: true, meta: { account, devices: rule.devices },
  });
  if (!result || result.confirmed !== true) throw new Error('Broker did not confirm the ACL of ' + account + '.');
  return result;
}

let assignRoom = null;
function setRoomAssigner(fn) { assignRoom = fn; }

const service = createDeviceAccessService({
  db: knex,
  verifyDevice,
  syncBroker,
  assignRoom: (deviceId, roomId, account) => (assignRoom ? assignRoom(deviceId, roomId, account) : Promise.reject(new Error('room assignment unavailable'))),
});

module.exports = Object.assign(service, { setRoomAssigner, policy, ACCOUNT_RULE_SOURCE });
