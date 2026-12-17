'use strict';
const remote = require('./remoteClients.js');
const { createKnexStore } = require('./store.js');
const { createSealer } = require('./sealing.js');
const { createProvisioningService, ProvisioningError } = require('./provisioningService.js');
const { createDeviceHooks } = require('./deviceHooks.js');

/**
 * Process-wide provisioning service built from .env (lazy, so web_manager still
 * starts when PKI_URL / BROKER_REGISTRY_URL are not configured; the MQTT
 * certificate endpoints then answer 503 broker_not_configured).
 *
 *   MQTT_PROVISIONING_RECONCILE_MS   reconciliation period (default 300000, 0 = off)
 *   MQTT_PROVISIONING_REMOVE_ORPHANS revoke broker entries of source "provisioning"
 *                                    that the database does not know (default false)
 */
let instance = null;
let timer = null;
let brokerInstance = null;

/** Broker Registry client (ACL of user accounts / integrations); 503 when not configured. */
function broker() {
  if (brokerInstance) return brokerInstance;
  brokerInstance = remote.brokerFromEnv(process.env);
  if (!brokerInstance) throw new ProvisioningError(503, 'broker_not_configured', 'BROKER_REGISTRY_URL is not configured on this server.');
  return brokerInstance;
}

function get() {
  if (instance) return instance;
  const clients = remote.fromEnv(process.env);
  if (!clients) {
    throw new ProvisioningError(503, 'broker_not_configured', 'PKI_URL / BROKER_REGISTRY_URL are not configured on this server.');
  }
  const knex = require('../../config/knex.js');
  instance = createProvisioningService({
    store: createKnexStore(knex),
    pki: clients.pki,
    broker: clients.broker,
    sealer: createSealer(process.env.PROVISIONING_SEAL_KEY || null),
    hooks: { device: createDeviceHooks(knex) },
  });
  return instance;
}

function isConfigured() {
  return Boolean(process.env.PKI_URL && process.env.BROKER_REGISTRY_URL);
}

function startReconciler() {
  const period = Number(process.env.MQTT_PROVISIONING_RECONCILE_MS == null ? 300000 : process.env.MQTT_PROVISIONING_RECONCILE_MS);
  if (timer || !period || !isConfigured()) return;
  const run = async () => {
    try {
      const report = await get().reconcile({ removeOrphans: process.env.MQTT_PROVISIONING_REMOVE_ORPHANS === 'true' });
      const changed = ['resumed', 'revoked', 'repaired', 'wiped'].some((k) => report[k].length);
      if (changed || report.failed.length || report.errors.length || report.orphans.length) {
        console.info('[provisioning] reconcile: ' + JSON.stringify(report));
      }
    } catch (e) {
      console.warn('[provisioning] reconcile failed: ' + e.message);
    }
  };
  timer = setInterval(run, period);
  timer.unref();
}

module.exports = { get, broker, isConfigured, startReconciler, ProvisioningError };
