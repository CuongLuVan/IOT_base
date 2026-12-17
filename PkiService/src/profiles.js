'use strict';
const fs = require('fs');

/**
 * Certificate profiles (validity in days: default / maximum). The built-in
 * values keep the behaviour of the first release (device 3650 days); each
 * deployment shortens them in PKI_PROFILES, a JSON file or inline JSON:
 *
 *   { "device":  { "defaultDays": 365, "maxDays": 825 },
 *     "service": { "defaultDays": 90 } }
 *
 * Only the fields given are replaced. Certificates already issued keep their
 * own notAfter: a shorter profile applies from the next renewal on.
 *
 *   PKI_MAX_RECOVERY_DAYS   how long after notAfter an expired certificate may
 *                           still be renewed through an admin recovery ticket
 *                           (default 180, 0 = never)
 */
const BUILT_IN = Object.freeze({
  device: Object.freeze({ defaultDays: 3650, maxDays: 3650, espLimits: true }),
  service: Object.freeze({ defaultDays: 90, maxDays: 397, espLimits: false }),
  account: Object.freeze({ defaultDays: 365, maxDays: 397, espLimits: false }),
});
const ABSOLUTE_MAX_DAYS = 3650;

function readOverrides(source) {
  if (!source) return {};
  const text = String(source).trim().startsWith('{') ? source : fs.readFileSync(source, 'utf8');
  const value = JSON.parse(text);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('PKI_PROFILES must be a JSON object.');
  return value;
}

function buildProfiles(overrides = {}) {
  const out = {};
  for (const [name, base] of Object.entries(BUILT_IN)) {
    const o = overrides[name] || {};
    const spec = Object.assign({}, base);
    for (const field of ['defaultDays', 'maxDays']) {
      if (o[field] == null) continue;
      if (!Number.isInteger(o[field]) || o[field] < 1 || o[field] > ABSOLUTE_MAX_DAYS) {
        throw new Error('PKI_PROFILES.' + name + '.' + field + ' must be an integer 1-' + ABSOLUTE_MAX_DAYS + '.');
      }
      spec[field] = o[field];
    }
    if (o.maxDays != null && o.defaultDays == null && spec.defaultDays > spec.maxDays) spec.defaultDays = spec.maxDays;
    if (spec.defaultDays > spec.maxDays) throw new Error('PKI_PROFILES.' + name + ': defaultDays exceeds maxDays.');
    out[name] = Object.freeze(spec);
  }
  const unknown = Object.keys(overrides).filter((k) => !BUILT_IN[k]);
  if (unknown.length) throw new Error('PKI_PROFILES has unknown profiles: ' + unknown.join(', '));
  return Object.freeze(out);
}

function profilesFromEnv(env = process.env) {
  return buildProfiles(readOverrides(env.PKI_PROFILES));
}

function maxRecoveryDaysFromEnv(env = process.env) {
  const v = env.PKI_MAX_RECOVERY_DAYS == null ? 180 : Number(env.PKI_MAX_RECOVERY_DAYS);
  if (!Number.isInteger(v) || v < 0 || v > 3650) throw new Error('PKI_MAX_RECOVERY_DAYS must be 0-3650.');
  return v;
}

module.exports = { BUILT_IN, buildProfiles, profilesFromEnv, maxRecoveryDaysFromEnv };
