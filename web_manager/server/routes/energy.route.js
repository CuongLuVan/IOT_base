const express = require('express');
const isAuthenMutile = require('../middlewares/authenticateMutile');
const ctrl = require('../controllers/energy.controller.js');

// Energy metering: readings, kWh / cost, alerts, tariff. docs/Energy.md
const router = express.Router();
router.post('/latest', isAuthenMutile, ctrl.latest);
router.post('/summary', isAuthenMutile, ctrl.summary);
router.post('/alerts', isAuthenMutile, ctrl.alerts);
router.post('/alerts/ack', isAuthenMutile, ctrl.acknowledge);
router.post('/settings', isAuthenMutile, ctrl.settings);

module.exports = router;
