'use strict';
const { nowIso } = require('../lib/time');
const { uuid } = require('../lib/ids');

// Vendor-independent AC adapter (info.md §12). An adapter exposes:
//   send(device, command) -> {sent:true}   (throws on failure)
//   supportsFeedback(device)
// MQTT-capable ACs get command/status topics; one-way devices (IR blaster...) have no feedback.

function commandTopic(device, zone) {
  return device.mqtt_topic || `office/${zone.office_id}/zone/${zone.id}/ac/${device.device_id}/command`;
}

function buildCommandPayload({ command_id, temperature, requested_by, proposal_id }) {
  // timestamp + nonce are mandatory for the broker replay protection (info.md §4).
  return {
    command_id, action: 'set_temperature', temperature, requested_by, proposal_id,
    timestamp: nowIso(), nonce: uuid(),
  };
}

function createAcAdapter(ctx) {
  async function send(device, zone, command) {
    const payload = buildCommandPayload(command);
    if (ctx.config.ac.simulate) {
      // Dev/demo: no MQTT. Feedback-capable devices "answer" like a real one would.
      setImmediate(() => {
        if (device.supports_feedback) {
          ctx.acStatus.handle({ ac_id: device.device_id, power: 'on', setpoint: payload.temperature, last_command_id: payload.command_id, source: 'remote_command', timestamp: nowIso(), nonce: uuid() }, device).catch(() => {});
        }
      });
      return { sent: true, payload, simulated: true };
    }
    if (device.integration_type === 'mqtt' || device.mqtt_topic) {
      if (!ctx.mqtt || !ctx.mqtt.connected()) throw new Error('mqtt_not_connected');
      await ctx.mqtt.publish(commandTopic(device, zone), payload);
      return { sent: true, payload };
    }
    // ir / modbus / api: a concrete bridge in ctx.bridges[type] (ir: services/irBridge.js).
    // bridge.send -> {payload, awaitAck}: awaitAck = the command stays SENT until the bridge acks it.
    const bridge = ctx.bridges && ctx.bridges[device.integration_type];
    if (!bridge) throw new Error(`no_adapter_for_${device.integration_type}`);
    if (typeof bridge.send === 'function') {
      const out = await bridge.send(device, zone, payload);
      return { sent: true, payload: out.payload || payload, awaitAck: Boolean(out.awaitAck) };
    }
    await bridge.setTemperature(device, payload.temperature, payload);
    return { sent: true, payload };
  }
  return { send, commandTopic, buildCommandPayload };
}
module.exports = { createAcAdapter, buildCommandPayload, commandTopic };
