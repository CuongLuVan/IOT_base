'use strict';
// Same canonical form + HMAC as mqttBroker/MqttBroker1885.js (canonicalizePayloadValue).
const crypto = require('crypto');

function canonicalize(value) {
  if (Array.isArray(value)) return '[' + value.map(canonicalize).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map((k) => JSON.stringify(k) + ':' + canonicalize(value[k])).join(',') + '}';
  }
  return JSON.stringify(value);
}

function sign(payload, keyId, secret) {
  const { signature, keyId: _k, ...body } = payload;
  const sig = crypto.createHmac('sha256', secret).update(canonicalize(body)).digest('hex');
  return { ...body, keyId, signature: sig };
}

module.exports = { canonicalize, sign };
