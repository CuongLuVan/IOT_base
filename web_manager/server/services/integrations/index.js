'use strict';
/**
 * Ecosystem adapters (docs/Integrations.md). An adapter is
 *   { name, topics: [mqtt filters it needs], refresh(): Promise, onMessage(topic, payload): Promise, tick(): Promise }
 * created with injected device / MQTT functions, so it never sees the device
 * password or wire format directly. Enabled from .env; nothing runs by default.
 *
 *   HA_DISCOVERY=true            Home Assistant MQTT Discovery (haBridge.js)
 *   HA_ACCOUNT=customer_12       account whose devices (own + shared) are exposed
 *   HA_DISCOVERY_PREFIX=homeassistant   HA_BASE_TOPIC=iot/ha
 *   HA_MANAGE_ACL=true           add the needed topics to the broker ACL through the
 *                                Broker Registry API (web_manager rule + HA_CLIENT_ID
 *                                rule, default home_assistant)
 */
const mqttService = require('../mqtt/mqttService.js');
const deviceStatus = require('../mqtt/deviceStatusService.js');
const access = require('../deviceAccess/index.js');
const provisioning = require('../mqttProvisioning/index.js');
const ha = require('./homeAssistant.js');
const { createHaBridge } = require('./haBridge.js');

const adapters = [];
const REFRESH_MS = 60000;

function startHomeAssistant() {
  const account = process.env.HA_ACCOUNT || '';
  if (!/^(admin|customer)_\d{1,10}$/.test(account)) {
    console.warn('[HA] HA_ACCOUNT must be admin_<id> or customer_<id>; Home Assistant bridge not started.');
    return null;
  }
  const options = { prefix: process.env.HA_DISCOVERY_PREFIX || 'homeassistant', base: process.env.HA_BASE_TOPIC || 'iot/ha' };
  if (process.env.HA_MANAGE_ACL === 'true') {
    const topics = ha.aclTopics(options);
    const webId = (mqttService.options && mqttService.options.clientId) || process.env.MQTT_CLIENT_ID || 'web_manager';
    // merge: adds the topics to the effective rule instead of adding a hiding one.
    const ensure = (clientId, t) => provisioning.broker().updateAcl(clientId, Object.assign({ mode: 'merge', source: 'web_manager/home_assistant' }, t));
    Promise.resolve()
      .then(() => ensure(webId, topics.bridge))
      .then(() => ensure(process.env.HA_CLIENT_ID || 'home_assistant', topics.homeAssistant))
      .catch((e) => console.warn('[HA] ACL not updated: ' + e.message));
  }
  return createHaBridge({
    options,
    listDevices: () => access.listAccessible(account),
    publish: (topic, payload, { retain }) => mqttService.publish(topic, payload, 1, retain),
    subscribe: (topic) => deviceStatus.watch(topic),
    sendCommand: (device, command) => deviceStatus.publishCommand(device, command),
    requestStatus: (device) => deviceStatus.requestStatus(device, true),
  });
}

async function start() {
  if (process.env.HA_DISCOVERY === 'true') {
    const bridge = startHomeAssistant();
    if (bridge) adapters.push(bridge);
  }
  if (!adapters.length) return;
  mqttService.on('message', (item) => {
    for (const a of adapters) a.onMessage(item.topic, item.payload).catch((e) => console.warn('[' + a.name + '] ' + e.message));
  });
  const cycle = async () => {
    try {
      await deviceStatus.ensureConnected();
      for (const a of adapters) {
        for (const t of a.topics) if (!mqttService.subscriptions.includes(t)) await mqttService.subscribe(t).catch((e) => console.warn('[' + a.name + '] subscribe ' + t + ': ' + e.message));
        await a.refresh();
        await a.tick();
      }
    } catch (e) {
      console.warn('[Integrations] ' + e.message);
    }
  };
  setTimeout(cycle, 5000).unref();
  setInterval(cycle, REFRESH_MS).unref();
}

start();

module.exports = { adapters };
