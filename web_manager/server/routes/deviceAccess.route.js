const express = require('express');
const isAuthenMutile = require('../middlewares/authenticateMutile');
const ctrl = require('../controllers/deviceAccess.controller.js');

// Device pairing, sharing, ownership transfer and account MQTTS credentials.
// Admin or customer token. docs: web_manager/docs/DeviceAccess.md
const router = express.Router();
router.post('/list', isAuthenMutile, ctrl.list);
router.post('/pair', isAuthenMutile, ctrl.pair);
router.post('/members', isAuthenMutile, ctrl.members);
router.post('/invite', isAuthenMutile, ctrl.invite);
router.post('/invite/cancel', isAuthenMutile, ctrl.cancelInvite);
router.post('/accept', isAuthenMutile, ctrl.accept);
router.post('/revoke', isAuthenMutile, ctrl.revoke);
router.post('/leave', isAuthenMutile, ctrl.leave);
router.post('/transfer', isAuthenMutile, ctrl.transfer);
router.post('/broker-sync', isAuthenMutile, ctrl.brokerSync);
router.post('/mqtt-credentials', isAuthenMutile, ctrl.mqttCredentials);
router.post('/mqtt-credentials/get', isAuthenMutile, ctrl.getMqttCredentials);

module.exports = router;
