'use strict';
const { nowIso } = require('../lib/time');

// Handles AC status messages: confirms executed commands (COMPLETED) and detects manual changes.
function createAcStatusService(ctx) {
  async function handle(data, deviceRow) {
    const { db } = ctx;
    const device = deviceRow || await db('ac_devices').where({ device_id: data.ac_id || data.device_id }).first();
    if (!device) return { handled: false, reason: 'unknown_device' };
    const setpoint = Number(data.setpoint);
    const known = device.current_setpoint;
    await db('ac_devices').where({ id: device.id }).update({
      current_setpoint: Number.isFinite(setpoint) ? setpoint : known, status: data.power === 'off' ? 'off' : 'online', last_seen_at: nowIso(),
    });
    const cmd = data.last_command_id ? await db('ac_commands').where({ id: data.last_command_id, ac_device_id: device.id }).first() : null;
    if (cmd && ['SENT', 'PENDING'].includes(cmd.status)) {
      const target = JSON.parse(cmd.command_payload || '{}').temperature;
      if (Number.isFinite(setpoint) && setpoint === target) {
        await db('ac_commands').where({ id: cmd.id }).update({ status: 'COMPLETED', executed_at: nowIso() });
        await ctx.proposals.transition(cmd.proposal_id, ['EXECUTING'], { status: 'COMPLETED' });
        return { handled: true, completed: true };
      }
      return { handled: true, completed: false };
    }
    // Setpoint changed by someone else (remote/wall unit): pause automatic proposals.
    const manual = data.source === 'manual' || (Number.isFinite(setpoint) && known !== null && setpoint !== known && !cmd);
    const executing = await db('ac_commands').where({ ac_device_id: device.id, status: 'SENT' }).first();
    if (manual && !executing) {
      await ctx.setManualOverride(device.zone_id, null, 'ac_status_manual_change');
      return { handled: true, manual: true };
    }
    return { handled: true };
  }
  return { handle };
}
module.exports = { createAcStatusService };
