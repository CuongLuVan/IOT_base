const express = require('express');
const authRoutes = require('./auth.route.js');
const userRoutes = require('./user.route.js');
const enterpriseRoutes = require('./enterprise.route.js');
const groupRoutes = require('./group.route.js');
const customerRoutes = require('./customer.route.js');
const documentRoutes = require('./document.route.js');
const serviceRoutes = require('./service.api.route.js');
const socialRoutes = require('./social.route.js');
const mqttRoutes = require('./mqtt.route.js');
const mongodbRoutes = require('./mongodb.route.js');
const invoiceRoutes = require('./invoice.route.js');
const roomRoutes = require('./room.route.js');
const locationRoutes = require('./location.route.js');
const roomIotDataRoutes = require('./roomIotData.route.js');
require('../services/mqtt/roomSensorIngestion.js');
// Ecosystem adapters (Home Assistant MQTT Discovery), off unless enabled in .env.
require('../services/integrations/index.js');

const router = express.Router();

router.use('/auth', authRoutes);
router.use('/document', documentRoutes);
router.use('/users', userRoutes);
router.use('/enterprises', enterpriseRoutes);
router.use('/groups', groupRoutes);
router.use('/customers', customerRoutes);
router.use('/service', serviceRoutes);
router.use('/social', socialRoutes);
router.use('/mqtt', mqttRoutes);
router.use('/mongodb', mongodbRoutes);
router.use('/invoice', invoiceRoutes);
router.use('/rooms', roomRoutes);
router.use('/locations', locationRoutes);
router.use('/iot', roomIotDataRoutes);
router.use('/device-access', require('./deviceAccess.route.js'));
router.use('/mqtt-clients', require('./mqttClients.route.js'));
router.use('/energy', require('./energy.route.js'));

module.exports = router;
