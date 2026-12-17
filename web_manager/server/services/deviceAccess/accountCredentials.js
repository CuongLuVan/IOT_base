'use strict';

/**
 * MQTTS client certificate of a user account ("acc_<account>", docs/DeviceAccess.md).
 *
 * Issued through the provisioning service (kind "account"): web_manager
 * generates the key, the PKI service signs its CSR, the Broker Registry
 * registers the certificate; success only once the broker confirmed (ACTIVE).
 * web_manager is the custodian of the account key (sealed in the provisioning
 * row, PROVISIONING_SEAL_KEY) so the account can fetch it again after a new
 * login on any browser. The ACL of the account is the device-sharing rule
 * (syncAccount -> Broker Registry), not part of the certificate registration.
 *
 * deps (injected for tests):
 *   provisioning  { register, rotate, describeAccount }
 *   syncAccount(account) -> {synced, publish, subscribe}
 *   broker: {host, port, protocol}     what a client must connect to
 *   clientIdOf(account) -> 'acc_<account>'
 */
function createAccountCredentials({ provisioning, syncAccount, broker, clientIdOf }) {
  function shape(account, row, { includeKey }) {
    const clientId = clientIdOf(account);
    if (!row) return { issued: false, clientId, broker };
    const out = {
      issued: true,
      clientId,
      fingerprint256: row.fingerprint256,
      notAfter: row.not_after,
      caCertificate: row.ca_certificate,
      certificate: row.certificate,
      broker,
    };
    if (includeKey) out.privateKey = row.secrets ? row.secrets.privateKey : null;
    return out;
  }

  async function describe(account, { includeKey = false } = {}) {
    return shape(account, await provisioning.describeAccount(clientIdOf(account), { includeKey }), { includeKey });
  }

  /**
   * Issues (or with rotate replaces) the certificate, then syncs the account ACL.
   * Without rotate an existing certificate is kept: returns it with created = false.
   * rotate: the old certificate stops at once (grace 0, its sessions are closed).
   */
  async function ensure(account, { rotate = false } = {}) {
    const clientId = clientIdOf(account);
    const actor = 'account:' + account;
    const current = await provisioning.describeAccount(clientId);
    if (current && !rotate) {
      const acl = await syncAccount(account);
      return Object.assign(await describe(account, { includeKey: true }), { created: false, acl });
    }
    if (current) {
      await provisioning.rotate(clientId, { idempotencyKey: 'account-rotate:' + clientId + ':' + (current.generation + 1), actor, graceSeconds: 0 });
    } else {
      await provisioning.register({ clientId, kind: 'account', keyMode: 'server_generated', acl: null, label: 'Tài khoản ' + account, actor });
    }
    const acl = await syncAccount(account);
    return Object.assign(await describe(account, { includeKey: true }), { created: true, acl });
  }

  return { ensure, describe };
}

// Host / port a user's MQTT client connects to (the broker's public address).
function brokerAddressFromEnv() {
  return {
    host: process.env.MQTT_PUBLIC_HOST || process.env.MQTT_HOST || 'localhost',
    port: Number(process.env.MQTT_PUBLIC_PORT || process.env.MQTT_PORT || 1885),
    protocol: 'mqtts',
  };
}

function fromEnv({ provisioning, syncAccount, clientIdOf }) {
  return createAccountCredentials({ provisioning, syncAccount, clientIdOf, broker: brokerAddressFromEnv() });
}

module.exports = { createAccountCredentials, fromEnv, brokerAddressFromEnv };
