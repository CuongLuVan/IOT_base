const express = require('express');
const isAuthenticated = require('../middlewares/authenticate.js');
const authorizeMqtt = require('../middlewares/authorizeMqtt.js');
const { api } = require('../controllers/mqttCertificate.controller.js');
const identity = require('../controllers/mqttIdentity.controller.js').api;

/**
 * /api/mqtt-clients: MQTT client provisioning (admin levels only, like /api/mqtt).
 * Mutating calls take an Idempotency-Key header: repeating it after a lost
 * answer resumes the same operation instead of issuing a second certificate.
 */
const router = express.Router();
router.use(isAuthenticated, authorizeMqtt);

router.post('/register', api.register);
router.post('/handover/claim', api.claimHandover);
router.post('/handover/confirm', api.confirmHandover);
router.post('/reconcile', api.reconcile);
router.get('/certificates', api.certificates);
// Cloned-identity detection and handling (controllers/mqttIdentity.controller.js)
router.get('/identity/overview', identity.overview);
router.get('/identity/alerts', identity.alerts);
router.post('/identity/alerts/:alertId/ack', identity.acknowledge);
router.get('/:clientId/identity', identity.describe);
router.post('/:clientId/quarantine', identity.quarantine);
router.post('/:clientId/release', identity.release);
router.post('/:clientId/compromise', identity.compromise);
router.post('/:clientId/recovery', identity.recovery);
router.post('/:clientId/reissue', identity.reissue);
router.get('/:clientId', api.status);
router.put('/:clientId/acl', api.updateAcl);
router.post('/:clientId/renew', api.renew);
router.post('/:clientId/rotate', api.rotate);
router.post('/:clientId/revoke', api.revoke);
router.post('/:clientId/renewal-request', api.requestRenewal);
router.post('/:clientId/recovery-ticket', api.recoveryTicket);

module.exports = router;
