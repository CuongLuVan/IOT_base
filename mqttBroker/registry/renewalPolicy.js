'use strict';
const fs = require('fs');
const path = require('path');

/**
 * Renewal policy of the broker (mqtt_renewal_policy.json next to the broker
 * files, optional; re-read on every request like the other broker files).
 *
 *   {
 *     "defaults": { "renewBeforeDays": 30, "graceDays": 7, "rotateKey": true, "allowSameKey": true,
 *                   "checkIntervalHours": 12, "retryMinMinutes": 5, "retryMaxMinutes": 360,
 *                   "validityDays": null, "recoveryTicketHours": 72 },
 *     "kinds":   { "device": { "graceDays": 14 }, "service": { "graceDays": 1 } },
 *     "clients": { "web_manager": { "kind": "service" }, "dev1": { "renewBeforeDays": 45 } },
 *     "defaultKind": "device"
 *   }
 *
 * renewBeforeDays  the client asks for a new certificate this long before notAfter
 * graceDays        the previous certificate stays accepted this long after a renewal,
 *                  unless the client connects with the new one first (then it is retired)
 * validityDays     requested from the PKI (null = the PKI profile default)
 * kind             PKI profile: device | service | account
 */
const POLICY_FILE = 'mqtt_renewal_policy.json';
const KINDS = ['device', 'service', 'account'];
const DEFAULTS = Object.freeze({
  renewBeforeDays: 30,
  graceDays: 7,
  rotateKey: true,
  allowSameKey: true,
  checkIntervalHours: 12,
  retryMinMinutes: 5,
  retryMaxMinutes: 360,
  validityDays: null,
  recoveryTicketHours: 72,
});
const LIMITS = {
  renewBeforeDays: [1, 365], graceDays: [0, 30], checkIntervalHours: [1, 168], retryMinMinutes: [1, 1440],
  retryMaxMinutes: [1, 10080], validityDays: [1, 3650], recoveryTicketHours: [1, 720],
};

function check(field, value, where) {
  if (value == null) return;
  if (field === 'rotateKey' || field === 'allowSameKey') {
    if (typeof value !== 'boolean') throw new Error(where + '.' + field + ' must be true or false.');
    return;
  }
  if (field === 'kind') {
    if (!KINDS.includes(value)) throw new Error(where + '.kind must be one of ' + KINDS.join(', ') + '.');
    return;
  }
  const range = LIMITS[field];
  if (!range) throw new Error(where + ': unknown field ' + field + '.');
  if (!Number.isInteger(value) || value < range[0] || value > range[1]) throw new Error(where + '.' + field + ' must be an integer ' + range[0] + '-' + range[1] + '.');
}

function validate(raw) {
  const value = raw || {};
  for (const [section, entries] of [['defaults', { defaults: value.defaults || {} }], ['kinds', value.kinds || {}], ['clients', value.clients || {}]]) {
    for (const [name, spec] of Object.entries(entries)) {
      if (!spec || typeof spec !== 'object') throw new Error(section + '.' + name + ' must be an object.');
      if (section === 'kinds' && !KINDS.includes(name)) throw new Error('kinds.' + name + ' is not a known kind.');
      for (const [field, v] of Object.entries(spec)) check(field, v, section + '.' + name);
    }
  }
  if (value.defaultKind != null) check('kind', value.defaultKind, 'defaultKind');
  return value;
}

function createRenewalPolicy({ brokerDir, file = path.join(brokerDir, POLICY_FILE), log = console }) {
  let cache = { mtimeMs: -1, value: validate({}) };

  function load() {
    let stat = null;
    try { stat = fs.statSync(file); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    if (!stat) return validate({});
    if (stat.mtimeMs !== cache.mtimeMs) {
      try {
        cache = { mtimeMs: stat.mtimeMs, value: validate(JSON.parse(fs.readFileSync(file, 'utf8'))) };
      } catch (e) {
        // Keep the last valid policy: a typo must not stop renewals.
        log.error && log.error('[renewal] ' + POLICY_FILE + ' ignored: ' + e.message);
      }
    }
    return cache.value;
  }

  /** Effective policy of one client: defaults < kinds[kind] < clients[clientId]; entry.kind wins over defaultKind. */
  function forClient(clientId, entry = null) {
    const p = load();
    const own = (p.clients || {})[clientId] || {};
    const kind = own.kind || (entry && KINDS.includes(entry.kind) ? entry.kind : null) || p.defaultKind || 'device';
    const merged = Object.assign({}, DEFAULTS, p.defaults || {}, (p.kinds || {})[kind] || {}, own, { kind });
    if (merged.retryMaxMinutes < merged.retryMinMinutes) merged.retryMaxMinutes = merged.retryMinMinutes;
    return merged;
  }

  return { forClient, load };
}

/** renewAfter = notAfter - renewBeforeDays; due when now >= renewAfter. */
function schedule(notAfterMs, policy, nowMs) {
  if (!Number.isFinite(notAfterMs)) return { renewAfter: null, due: false, expired: false, daysLeft: null };
  const renewAfter = notAfterMs - policy.renewBeforeDays * 86400000;
  return {
    renewAfter: new Date(renewAfter).toISOString(),
    due: nowMs >= renewAfter,
    expired: nowMs >= notAfterMs,
    daysLeft: Math.floor((notAfterMs - nowMs) / 86400000),
  };
}

module.exports = { createRenewalPolicy, schedule, DEFAULTS, KINDS, POLICY_FILE, validate };
