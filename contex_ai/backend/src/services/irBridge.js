'use strict';
const crypto = require('crypto');
const { nowIso } = require('../lib/time');

// IR air conditioner bridge: a DeviceIOT ESP32 with an IR LED (SUPPORT_IR_AC, com 16) sends
// the full AC state through IRremoteESP8266's IRac (DeviceIOT/docs/IrAc.md).
//
//   backend -> sub_c/{bridge_client_id}: {"com":16,"pr":"DAIKIN","md":1,"pw":1,"mo":2,"tp":26,"fn":0,"cid":N,"pa":"..",
//                                          "timestamp":..,"nonce":".."}
//   device  -> pub_c/{bridge_client_id}: {"rc":16,"rs":0,"cid":N}
//
// The ack proves the ESP32 emitted the IR frame, not that the AC received it: IR is one-way,
// so a confirmed command ends as SENT_UNVERIFIED / COMPLETED_UNVERIFIED, never COMPLETED.
// No ack within AC_COMMAND_TIMEOUT_SEC -> resend up to AC_COMMAND_RETRIES, then FAILED.

const COM_IR_AC = 16;
// Wire numbers; keep in step with DeviceIOT/IrAcCommand.cpp.
const MODES = { auto: 1, cool: 2, heat: 3, dry: 4, fan: 5 };
const FANS = { auto: 0, min: 1, low: 2, medium: 3, high: 4, max: 5 };
// rs values of DeviceIOT/CommandResult.h.
const RS_TEXT = { 1: 'conflict', 2: 'invalid_ir_state', 3: 'not_found', 5: 'ir_not_ready', 6: 'wrong_device_password', 7: 'busy' };

const newSeq = () => crypto.randomInt(1, 2 ** 31 - 1);

function commandTopic(device) {
  if (device.command_topic) return device.command_topic;
  if (!device.bridge_client_id) throw new Error('ir_bridge_not_configured');
  return `sub_c/${device.bridge_client_id}`;
}

function buildIrCommand(device, { temperature, power = 'on', mode, fan }, seq) {
  if (!device.ir_protocol) throw new Error('ir_protocol_not_configured');
  const m = MODES[mode || device.default_mode || 'cool'];
  const f = FANS[fan || device.default_fan || 'auto'];
  if (m === undefined) throw new Error('invalid_ir_mode');
  if (f === undefined) throw new Error('invalid_ir_fan');
  const t = Math.round(Number(temperature));
  if (power === 'on' && !(t >= 16 && t <= 30)) throw new Error('invalid_ir_temperature');
  const cmd = { com: COM_IR_AC, pr: String(device.ir_protocol).toUpperCase(), pw: power === 'off' ? 0 : 1, mo: m, tp: t, fn: f, cid: seq };
  if (Number.isInteger(device.ir_model) && device.ir_model > 0) cmd.md = device.ir_model;
  return cmd;
}

function createIrBridge(ctx) {
  const { db } = ctx;

  // Called by acAdapter.send. Returns the stored payload (without the device password).
  async function send(device, zone, base) {
    if (!ctx.mqtt || !ctx.mqtt.connected()) throw new Error('mqtt_not_connected');
    const seq = newSeq();
    const cmd = { ...buildIrCommand(device, base, seq), timestamp: base.timestamp, nonce: base.nonce };
    const stored = { ...cmd, command_id: base.command_id, temperature: base.temperature, proposal_id: base.proposal_id, requested_by: base.requested_by };
    const wire = device.command_password ? { ...cmd, pa: device.command_password } : cmd;
    // A resend gets a new cid: a late ack of the previous attempt no longer matches.
    await db('ac_commands').where({ id: base.command_id }).update({ wire_seq: seq });
    await ctx.mqtt.publish(commandTopic(device), wire);
    return { payload: stored, awaitAck: true };
  }

  // {"rc":16,"rs":n,"cid":N} published by the bridge ESP32 on pub_c/{clientId}.
  async function handleAck(clientId, data) {
    const seq = Number(data.cid);
    if (!Number.isInteger(seq)) return { accepted: false, reason: 'ir_ack_without_cid' };
    const devices = await db('ac_devices').where({ bridge_client_id: clientId });
    if (!devices.length) return { accepted: false, reason: 'unknown_ir_bridge' };
    const cmd = await db('ac_commands').whereIn('ac_device_id', devices.map((d) => d.id)).andWhere({ wire_seq: seq }).first();
    if (!cmd) return { accepted: false, reason: 'unknown_ir_command' };
    if (cmd.status !== 'SENT') return { accepted: false, reason: 'ir_ack_late' };
    const device = devices.find((d) => d.id === cmd.ac_device_id);
    const now = nowIso();
    const rs = Number(data.rs);
    if (rs === 0) {
      const payload = JSON.parse(cmd.command_payload || '{}');
      await db('ac_commands').where({ id: cmd.id, status: 'SENT' }).update({ status: 'SENT_UNVERIFIED', acked_at: now, executed_at: now });
      const update = { status: payload.pw === 0 ? 'off' : 'online', last_seen_at: now };
      if (payload.pw !== 0 && Number.isFinite(payload.temperature)) update.current_setpoint = payload.temperature;
      await db('ac_devices').where({ id: device.id }).update(update);
      if (cmd.proposal_id) await ctx.proposals.transition(cmd.proposal_id, ['EXECUTING'], { status: 'COMPLETED_UNVERIFIED', status_note: 'ir_sent_no_state_feedback' });
      await ctx.audit({ action: 'ac.ir_ack', objectType: 'ac', objectId: device.id, details: { command_id: cmd.id, seq } });
      return { accepted: true, reason: 'ir_ack' };
    }
    const reason = RS_TEXT[rs] || `device_rs_${data.rs}`;
    await db('ac_commands').where({ id: cmd.id, status: 'SENT' }).update({ status: 'FAILED', acked_at: now, error_message: reason });
    if (cmd.proposal_id) await ctx.proposals.transition(cmd.proposal_id, ['EXECUTING'], { status: 'FAILED', status_note: reason });
    await ctx.notifier.toAdmins({ proposalId: cmd.proposal_id, title: 'Bộ phát IR từ chối lệnh điều hòa', body: `${device.device_id}: ${reason}` });
    return { accepted: true, reason: 'ir_nack', error: reason };
  }

  return { send, handleAck };
}

module.exports = { createIrBridge, buildIrCommand, COM_IR_AC, MODES, FANS };
