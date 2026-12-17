'use strict';
const energy = require('../services/energy/index.js');
const access = require('../services/deviceAccess/index.js');
const { AccessError } = require('../services/deviceAccess/deviceAccessService.js');

/**
 * /api/energy (admin or customer token). Reading: role view on the device.
 * Settings / tariff / acknowledging alerts: role manager. docs/Energy.md
 */
const account = (req) => access.policy.accountKey(req.auth.type, req.currentUser.users_id);
const body = (req) => req.body || {};

const handle = (action, minRole, fn) => async (req, res) => {
  try {
    const b = body(req);
    const { device } = await access.requireRole(account(req), b.mqtt_microservice_id, minRole);
    res.status(200).json(await fn(device.mqtt_microservice_id, b, req));
  } catch (error) {
    if (error instanceof AccessError || error.status) return res.status(error.status || 400).json({ error: error.message, code: error.code || null });
    console.error('[Energy] ' + action + ' failed:', error.message);
    res.status(500).json({ error: 'Unable to ' + action + '.' });
  }
};

module.exports = {
  latest: handle('read energy', 'view', async (id) => ({ latest: await energy.latest(id), settings: await energy.settings(id) })),
  summary: handle('summarize energy', 'view', (id, b) => energy.summary(id, { from: b.from, to: b.to, groupBy: b.group_by === 'month' ? 'month' : 'day' })),
  alerts: handle('list energy alerts', 'view', async (id, b) => ({ alerts: await energy.alerts(id, { includeAcknowledged: !!b.include_acknowledged, limit: b.limit }) })),
  acknowledge: handle('acknowledge alert', 'manager', (id, b, req) => energy.acknowledge(id, b.energy_alert_id, account(req))),
  settings: handle('save energy settings', 'manager', (id, b, req) => energy.saveSettings(id, b, account(req))),
};
