'use strict';
/**
 * Home Assistant MQTT Discovery: pure mapping DeviceIOT <-> HA (docs/HomeAssistant.md).
 *
 * HA never talks to the device topics (pub_c / sub_c): those carry the device
 * password ("pa") and the firmware wire format. The bridge (haBridge.js) republishes:
 *   <base>/<node>/state          {"port":1,"temperature":27.5,...}   retained
 *   <base>/<node>/availability   {"state":"online"|"offline"}        retained
 *   <base>/<node>/set/p<n>       command from HA: {"state":"ON","timestamp":..,"nonce":..}
 *   <prefix>/<component>/<node>/<object>/config   discovery, retained
 *
 * Every JSON publish through mqttBroker needs "timestamp" + "nonce" (replay
 * protection): the bridge's publishes get them from mqttService.protectPayload,
 * HA's commands from command_template below. HA drops unknown keys of a
 * discovery payload (extra=REMOVE_EXTRA), so the added fields are harmless.
 */
const NODE_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const MAX_CHANNELS = 8;

// HA template that makes a command JSON accepted by the broker's replay check.
const COMMAND_TEMPLATE = '{"state":"{{ value }}","timestamp":{{ (as_timestamp(now()) * 1000) | int }},"nonce":"{{ range(100000000, 999999999) | random }}{{ now().microsecond }}"}';

function nodeId(clientId) {
  if (!clientId) return null;
  const id = 'iot_' + String(clientId).replace(/[^a-zA-Z0-9_-]/g, '_');
  return NODE_RE.test(id) ? id : null;
}

// Sensors HA gets per firmware service; key = field of the state message.
const SENSORS = {
  temperature: { name: 'Nhiệt độ', device_class: 'temperature', unit_of_measurement: '°C', state_class: 'measurement' },
  humidity: { name: 'Độ ẩm', device_class: 'humidity', unit_of_measurement: '%', state_class: 'measurement' },
  aqi: { name: 'AQI', device_class: 'aqi', state_class: 'measurement' },
  pm25: { name: 'PM2.5', device_class: 'pm25', unit_of_measurement: 'µg/m³', state_class: 'measurement' },
  pm10: { name: 'PM10', device_class: 'pm10', unit_of_measurement: 'µg/m³', state_class: 'measurement' },
  pm1: { name: 'PM1', device_class: 'pm1', unit_of_measurement: 'µg/m³', state_class: 'measurement' },
  distance: { name: 'Khoảng cách', device_class: 'distance', unit_of_measurement: 'mm', state_class: 'measurement' },
  people_count: { name: 'Lượt người', state_class: 'total_increasing', icon: 'mdi:account-multiple' },
  power: { name: 'Công suất', device_class: 'power', unit_of_measurement: 'W', state_class: 'measurement' },
  voltage: { name: 'Điện áp', device_class: 'voltage', unit_of_measurement: 'V', state_class: 'measurement' },
  current: { name: 'Dòng điện', device_class: 'current', unit_of_measurement: 'A', state_class: 'measurement' },
  energy: { name: 'Điện năng', device_class: 'energy', unit_of_measurement: 'kWh', state_class: 'total_increasing' },
};
const SERVICE_SENSORS = {
  dust: ['temperature', 'humidity', 'aqi', 'pm25', 'pm10', 'pm1'],
  people_counter: ['temperature', 'humidity', 'distance', 'people_count'],
};
const POWER_SENSORS = ['power', 'voltage', 'current', 'energy'];

/**
 * device: {mqtt_microservice_id, mqtt_id (firmware clientId), content (name)}
 * info:   {channels, model, serviceName, hasPower}
 * Returns [{topic, payload (object | '' to delete)}].
 */
function buildDiscovery(device, info, { prefix = 'homeassistant', base = 'iot/ha', manufacturer = 'IOT_base' } = {}) {
  const node = nodeId(device.mqtt_id);
  if (!node) return [];
  const t = `${base}/${node}`;
  const common = {
    availability_topic: `${t}/availability`,
    availability_template: '{{ value_json.state }}',
    payload_available: 'online',
    payload_not_available: 'offline',
    device: {
      identifiers: [node],
      name: device.content || device.mqtt_id,
      manufacturer,
      model: info.model || 'DeviceIOT',
    },
  };
  const out = [];
  const channels = Math.min(Math.max(Number(info.channels) || 1, 1), MAX_CHANNELS);
  for (let n = 1; n <= channels; n++) {
    const bit = 2 ** (n - 1);
    out.push({
      topic: `${prefix}/switch/${node}/p${n}/config`,
      payload: Object.assign({
        name: channels === 1 ? 'Relay' : `Relay ${n}`,
        unique_id: `${node}_p${n}`,
        object_id: `${node}_p${n}`,
        state_topic: `${t}/state`,
        value_template: `{{ 'ON' if ((value_json.port | int(0)) // ${bit}) % 2 == 1 else 'OFF' }}`,
        command_topic: `${t}/set/p${n}`,
        command_template: COMMAND_TEMPLATE,
        payload_on: 'ON',
        payload_off: 'OFF',
        state_on: 'ON',
        state_off: 'OFF',
        qos: 1,
      }, common),
    });
  }
  const keys = (SERVICE_SENSORS[info.serviceName] || ['temperature', 'humidity']).concat(info.hasPower ? POWER_SENSORS : []);
  for (const key of keys) {
    out.push({
      topic: `${prefix}/sensor/${node}/${key}/config`,
      payload: Object.assign({
        unique_id: `${node}_${key}`,
        object_id: `${node}_${key}`,
        state_topic: `${t}/state`,
        value_template: `{{ value_json.${key} if value_json.${key} is defined and value_json.${key} is not none else none }}`,
      }, SENSORS[key], common),
    });
  }
  return out;
}

// Discovery topics to clear (empty retained payload) when a device is no longer exposed.
function removalTopics(previous) {
  return previous.map((p) => ({ topic: p.topic, payload: '' }));
}

/**
 * State message from a decoded firmware status (firmwareStatus.decodeFirmwareStatus)
 * and the optional "pw" object. Only known numbers are copied.
 */
function stateMessage(decoded, pw) {
  const out = {};
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  if (decoded) {
    const m = decoded.metrics || {};
    const d = decoded.device || {};
    if (Number.isInteger(d.port)) out.port = d.port;
    const map = { temperature: m.temperature, humidity: m.humidity, aqi: m.aqi, pm25: m.pm25, pm10: m.pm10, pm1: m.pm1, distance: m.distance, people_count: m.peopleCount };
    for (const [k, v] of Object.entries(map)) if (num(v) !== null) out[k] = v;
  }
  if (pw && typeof pw === 'object') {
    const map = { power: pw.w, voltage: pw.v, current: pw.a, energy: pw.kwh };
    for (const [k, v] of Object.entries(map)) { const n = Number(v); if (v !== undefined && v !== null && Number.isFinite(n)) out[k] = n; }
  }
  return out;
}

/** HA command -> {node, channel, on} or null (wrong topic / payload). */
function parseCommand(topic, payload, { base = 'iot/ha' } = {}) {
  const prefix = base + '/';
  if (typeof topic !== 'string' || !topic.startsWith(prefix)) return null;
  const parts = topic.slice(prefix.length).split('/');
  if (parts.length !== 3 || parts[1] !== 'set' || !NODE_RE.test(parts[0])) return null;
  const m = /^p([1-8])$/.exec(parts[2]);
  if (!m) return null;
  let state = String(payload || '').trim();
  if (state.startsWith('{')) {
    try { state = String(JSON.parse(state).state || ''); } catch (_) { return null; }
  }
  state = state.toUpperCase();
  if (state !== 'ON' && state !== 'OFF') return null;
  return { node: parts[0], channel: Number(m[1]), on: state === 'ON' };
}

// Firmware command for one channel: {"com":1,"value":v,"mask":m} changes only the masked ports.
function deviceCommand(channel, on) {
  const bit = 2 ** (channel - 1);
  return { com: 1, value: on ? bit : 0, mask: bit };
}

/** ACL entries HA and the bridge need (mqtt_acl.json; last matching rule wins). */
function aclTopics({ prefix = 'homeassistant', base = 'iot/ha' } = {}) {
  return {
    bridge: { publish: [`${prefix}/#`, `${base}/#`], subscribe: [`${base}/+/set/+`, `${prefix}/status`] },
    homeAssistant: { publish: [`${base}/+/set/+`, `${prefix}/status`], subscribe: [`${prefix}/#`, `${base}/#`] },
  };
}

module.exports = { buildDiscovery, removalTopics, stateMessage, parseCommand, deviceCommand, aclTopics, nodeId, COMMAND_TEMPLATE, SENSORS };
