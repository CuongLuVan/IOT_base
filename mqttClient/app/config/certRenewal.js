'use strict';
/**
 * Automatic renewal of THIS module's MQTT client certificate (packages/mqtt-cert-renewer).
 * Each clientId of mqttClient (logger MQTT_CLIENT_ID, context engine
 * MQTT_CONTEXT_CLIENT_ID) renews its own files in its own folder.
 *
 *   MQTT_RENEWAL_URL           broker renewal gateway, e.g. https://broker.example:8884 (unset = off)
 *   MQTT_CONTEXT_RENEWAL_URL   override for the context engine
 *   MQTT_RENEWAL_BEFORE_DAYS / _CHECK_HOURS / _ROTATE_KEY / _RECOVERY / _SERVER_CA / _SERVERNAME
 */
const path = require('path');

function loadRenewerPackage() {
  try { return require('iot-mqtt-cert-renewer'); } catch (e) {
    if (e.code !== 'MODULE_NOT_FOUND') throw e;
    return require(path.join(__dirname, '..', '..', '..', 'packages', 'mqtt-cert-renewer'));
  }
}

/** Starts the renewer for an mqtt.js client; returns it, or null when renewal is not configured. */
function startCertRenewal({ prefix = 'MQTT_', clientId, files, getClient, optionsObjects = [], log = console }) {
  const pkg = loadRenewerPackage();
  const renewer = pkg.renewerFromEnv({
    prefix, clientId, files, log,
    onRenewed: pkg.mqttJsReconnect(getClient, { optionsObjects, log }),
  });
  if (!renewer) return null;
  renewer.start();
  log.info && log.info('[cert-renewer] automatic renewal enabled for ' + clientId);
  return renewer;
}

module.exports = { startCertRenewal, loadRenewerPackage };
