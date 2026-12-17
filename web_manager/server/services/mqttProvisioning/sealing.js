'use strict';
const crypto = require('crypto');

/**
 * AES-256-GCM sealing of the secrets a provisioning row must keep for a while:
 * a server-generated device key until it is handed over, the HMAC key and the
 * legacy MQTT password until the broker confirmed the registration (retries
 * need them), and a user account's key (web_manager is its custodian).
 *
 * The key comes from PROVISIONING_SEAL_KEY (32 bytes, base64 or hex) and is
 * used by web_manager only. The row's idempotency key is bound as AAD, so a
 * sealed blob cannot be moved to another row.
 */
function parseKey(value) {
  if (!value) return null;
  const buf = /^[0-9a-fA-F]{64}$/.test(value) ? Buffer.from(value, 'hex') : Buffer.from(value, 'base64');
  if (buf.length !== 32) throw new Error('PROVISIONING_SEAL_KEY must be 32 bytes (64 hex characters or base64).');
  return buf;
}

function createSealer(keyValue) {
  const key = Buffer.isBuffer(keyValue) ? keyValue : parseKey(keyValue);

  function requireKey() {
    if (!key) throw Object.assign(new Error('PROVISIONING_SEAL_KEY is not configured.'), { status: 503, code: 'seal_key_missing', retryable: false });
    return key;
  }

  function seal(value, aad) {
    if (value == null) return null;
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', requireKey(), iv);
    cipher.setAAD(Buffer.from(String(aad)));
    const data = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
    return ['v1', iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), data.toString('base64url')].join('.');
  }

  function unseal(blob, aad) {
    if (!blob) return {};
    const [version, iv, tag, data] = String(blob).split('.');
    if (version !== 'v1') throw new Error('Unknown sealed secret format.');
    const decipher = crypto.createDecipheriv('aes-256-gcm', requireKey(), Buffer.from(iv, 'base64url'));
    decipher.setAAD(Buffer.from(String(aad)));
    decipher.setAuthTag(Buffer.from(tag, 'base64url'));
    return JSON.parse(Buffer.concat([decipher.update(Buffer.from(data, 'base64url')), decipher.final()]).toString('utf8'));
  }

  return { seal, unseal, configured: Boolean(key) };
}

module.exports = { createSealer, parseKey };
