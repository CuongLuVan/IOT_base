const express = require('express');
const authenticate = require('../middlewares/authenticate');
const authenticateCustomer = require('../middlewares/authenticateCustomer');
const automationService = require('../app/context/automationService.js');

// Scenes (one touch) and multi-device automations (app/context/automationEngine.js).
// Same owner key as contexts: "customer_<users_id>" / "admin_<users_id>".
//   POST /api/automation/list                         -> {automations:[...]}
//   POST /api/automation/save     definition (+ mqtt_automation_id to update)
//   POST /api/automation/delete   {mqtt_automation_id}
//   POST /api/automation/run      {mqtt_automation_id}  -> {runId}
//   POST /api/automation/history  {mqtt_automation_id?, limit?} -> {runs:[...]}
//   /api/automation/admin/...     same with an admin token
const router = express.Router();

function sendError(res, error, action) {
  if (error.status) return res.status(error.status).json({ error: error.message });
  console.error('[Automation] Failed to ' + action + ':', error.message);
  return res.status(500).json({ error: 'Unable to ' + action + '.' });
}

function routes(type, auth) {
  const prefix = type === 'admin' ? '/admin' : '';
  const owner = (req) => type + '_' + req.currentUser.users_id;
  const body = (req) => req.body || {};

  router.post(prefix + '/list', auth, (req, res) => {
    res.status(200).json({ automations: automationService.list(owner(req)) });
  });
  router.post(prefix + '/save', auth, async (req, res) => {
    try {
      res.status(200).json({ automation: await automationService.save(owner(req), req.currentUser.users_id, body(req)) });
    } catch (error) { sendError(res, error, 'save automation'); }
  });
  router.post(prefix + '/delete', auth, async (req, res) => {
    try {
      await automationService.remove(owner(req), body(req).mqtt_automation_id);
      res.status(200).json({ deleted: true });
    } catch (error) { sendError(res, error, 'delete automation'); }
  });
  router.post(prefix + '/run', auth, async (req, res) => {
    try {
      res.status(202).json(await automationService.run(owner(req), req.currentUser.users_id, body(req).mqtt_automation_id));
    } catch (error) { sendError(res, error, 'run automation'); }
  });
  router.post(prefix + '/history', auth, async (req, res) => {
    try {
      res.status(200).json({ runs: await automationService.history(owner(req), body(req).mqtt_automation_id, body(req).limit) });
    } catch (error) { sendError(res, error, 'read automation history'); }
  });
}

routes('customer', authenticateCustomer);
routes('admin', authenticate);

module.exports = router;
