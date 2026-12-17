'use strict';
const ha = require('./homeAssistant.js');
const { decodeFirmwareStatus } = require('../mqtt/firmwareStatus.js');

/**
 * Home Assistant bridge (adapter "home_assistant", docs/HomeAssistant.md).
 * Dependencies are injected so the logic is tested without a broker:
 *   listDevices(): Promise<[{mqtt_microservice_id, mqtt_id, mqtt_pub, mqtt_sub, mqtt_pass, content, role}]>
 *   publish(topic, payloadString, {retain}): Promise
 *   subscribe(topic): Promise<errorText|null>
 *   sendCommand(device, command): Promise    (adds "pa", checks the ACL)
 *   requestStatus(device): Promise
 * Only devices on which the configured account has role control or higher can be
 * switched from HA; role view devices are exposed read-only (no switch entity).
 */
const OFFLINE_AFTER_MS = 180000;

function describeModel(decoded) {
  const m = decoded.metrics;
  if (decoded.serviceName === 'people_counter') return { model: 'DeviceIOT', channels: 2, serviceName: 'people_counter' };
  if (decoded.serviceName === 'dust' && (m.aqi !== null || m.pm25 !== null)) return { model: 'DeviceIOT', channels: 2, serviceName: 'dust' };
  return { model: 'DeviceIOT8266', channels: 1, serviceName: 'basic' };
}

function createHaBridge({ listDevices, publish, subscribe, sendCommand, requestStatus, options = {}, now = () => Date.now(), log = console }) {
  const opts = { prefix: options.prefix || 'homeassistant', base: options.base || 'iot/ha' };
  const devices = new Map();   // node -> {device, info, lastSeen, state, discovery:[...], available}
  const byPub = new Map();     // mqtt_pub -> node

  function canControl(role) { return role === 'owner' || role === 'manager' || role === 'control'; }

  async function publishJson(topic, obj, retain = true) {
    try { await publish(topic, JSON.stringify(obj), { retain }); } catch (e) { log.warn('[HA] publish ' + topic + ' failed: ' + e.message); }
  }

  async function announce(entry) {
    if (!entry.info) return;   // model unknown until the first status message
    const list = ha.buildDiscovery(entry.device, Object.assign({}, entry.info, { hasPower: entry.hasPower }), opts)
      .filter((d) => canControl(entry.device.role) || !d.topic.includes('/switch/'));
    const stale = entry.discovery.filter((old) => !list.some((d) => d.topic === old.topic));
    for (const d of stale) await publish(d.topic, '', { retain: true }).catch(() => undefined);
    for (const d of list) await publishJson(d.topic, d.payload);
    entry.discovery = list;
  }

  async function setAvailable(entry, available) {
    if (entry.available === available) return;
    entry.available = available;
    await publishJson(`${opts.base}/${entry.node}/availability`, { state: available ? 'online' : 'offline' });
  }

  /** Re-reads the exposed devices; new ones are watched, removed ones are cleared from HA. */
  async function refresh() {
    const rows = await listDevices();
    const seen = new Set();
    for (const device of rows) {
      const node = ha.nodeId(device.mqtt_id);
      if (!node || !device.mqtt_pub) continue;
      seen.add(node);
      let entry = devices.get(node);
      if (!entry) {
        entry = { node, device, info: null, hasPower: false, lastSeen: 0, state: {}, discovery: [], available: null };
        devices.set(node, entry);
        const err = await subscribe(device.mqtt_pub);
        if (err) log.warn('[HA] cannot watch ' + device.mqtt_pub + ': ' + err);
        requestStatus(device).catch(() => undefined);
      } else if (entry.device.role !== device.role || entry.device.content !== device.content) {
        entry.device = device;
        await announce(entry);
      }
      entry.device = device;
      byPub.set(device.mqtt_pub, node);
    }
    for (const [node, entry] of devices) {
      if (seen.has(node)) continue;
      for (const d of ha.removalTopics(entry.discovery)) await publish(d.topic, '', { retain: true }).catch(() => undefined);
      await publish(`${opts.base}/${node}/availability`, '', { retain: true }).catch(() => undefined);
      await publish(`${opts.base}/${node}/state`, '', { retain: true }).catch(() => undefined);
      byPub.delete(entry.device.mqtt_pub);
      devices.delete(node);
    }
    for (const entry of devices.values()) await setAvailable(entry, entry.lastSeen > 0 && now() - entry.lastSeen < OFFLINE_AFTER_MS);
    return devices.size;
  }

  async function onMessage(topic, payload) {
    if (topic === `${opts.prefix}/status`) {
      if (String(payload).trim().toLowerCase().includes('online')) {
        for (const entry of devices.values()) { await announce(entry); entry.available = null; await setAvailable(entry, entry.lastSeen > 0 && now() - entry.lastSeen < OFFLINE_AFTER_MS); }
      }
      return 'ha_status';
    }
    const cmd = ha.parseCommand(topic, payload, opts);
    if (cmd) return handleCommand(cmd);
    const node = byPub.get(topic);
    if (!node) return null;
    let data;
    try { data = JSON.parse(payload); } catch (_) { return null; }
    const decoded = decodeFirmwareStatus(data);
    const hasPw = data && typeof data.pw === 'object' && data.pw !== null;
    if (!decoded && !hasPw) return null;
    const entry = devices.get(node);
    entry.lastSeen = now();
    let changed = false;
    if (decoded) {
      const info = describeModel(decoded);
      if (!entry.info || entry.info.channels !== info.channels || entry.info.serviceName !== info.serviceName) { entry.info = info; changed = true; }
    }
    if (hasPw && !entry.hasPower) { entry.hasPower = true; changed = true; }
    if (changed) await announce(entry);
    await setAvailable(entry, true);
    entry.state = Object.assign({}, entry.state, ha.stateMessage(decoded, hasPw ? data.pw : null));
    await publishJson(`${opts.base}/${node}/state`, entry.state);
    return 'state';
  }

  async function handleCommand(cmd) {
    const entry = devices.get(cmd.node);
    if (!entry) return 'unknown_device';
    if (!canControl(entry.device.role)) return 'forbidden';
    if (!entry.info || cmd.channel > entry.info.channels) return 'bad_channel';
    try {
      await sendCommand(entry.device, ha.deviceCommand(cmd.channel, cmd.on));
      setTimeout(() => { requestStatus(entry.device).catch(() => undefined); }, 1500).unref?.();
      return 'sent';
    } catch (e) {
      log.warn('[HA] command to ' + entry.device.mqtt_id + ' failed: ' + e.message);
      return 'failed';
    }
  }

  // Devices that stopped reporting become unavailable in HA.
  async function tick() {
    for (const entry of devices.values()) {
      if (entry.available && now() - entry.lastSeen >= OFFLINE_AFTER_MS) await setAvailable(entry, false);
    }
  }

  return { refresh, onMessage, tick, devices, name: 'home_assistant', topics: [`${opts.base}/+/set/+`, `${opts.prefix}/status`] };
}

module.exports = { createHaBridge, describeModel, OFFLINE_AFTER_MS };
