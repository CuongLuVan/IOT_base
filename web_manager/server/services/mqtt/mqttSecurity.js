const fs = require('fs');
const path = require('path');
const { createHmac, randomUUID } = require('crypto');

/**
 * Security required by mqttBroker/MqttBroker1885.js:
 *  - mTLS with an ECDSA P-256 client certificate registered for the clientId
 *    through the Broker Registry (enableTLSCertificate, enableECDSA);
 *  - "timestamp" + "nonce" in every JSON publish (enableAttack);
 *  - optional HMAC-SHA256 "keyId" + "signature" (enableMessageAuthentication).
 *
 * MQTT client credentials of THIS server only (separate from the PKI: the CA
 * key and other clients' files are never read here). Produced by
 * tools/mqtt-enroll.js, which keeps the private key on this host:
 *  MQTT_CREDENTIALS_DIR               folder with ca.crt, client.crt, client.key
 *  MQTT_TLS_CA / MQTT_TLS_CERT / MQTT_TLS_KEY
 *                                     explicit paths (override the folder; the
 *                                     older MQTT_CA_CERT / MQTT_CLIENT_CERT /
 *                                     MQTT_CLIENT_KEY names are still accepted)
 *  MQTT_REPLAY_PROTECTION=false       disable timestamp/nonce (broker enableAttack=false)
 *  MQTT_HMAC_SECRET, MQTT_HMAC_KEY_ID HMAC signing (key registered with the broker)
 */
const CREDENTIALS = {
  ca: { env: ['MQTT_TLS_CA', 'MQTT_CA_CERT'], file: 'ca.crt' },
  cert: { env: ['MQTT_TLS_CERT', 'MQTT_CLIENT_CERT'], file: 'client.crt' },
  key: { env: ['MQTT_TLS_KEY', 'MQTT_CLIENT_KEY'], file: 'client.key' },
};

function credentialPath(kind, env = process.env) {
  const spec = CREDENTIALS[kind];
  const explicit = spec.env.map((name) => env[name]).find(Boolean);
  if (explicit) return explicit;
  return env.MQTT_CREDENTIALS_DIR ? path.join(env.MQTT_CREDENTIALS_DIR, spec.file) : '';
}

function readCredential(kind, env = process.env) {
  const file = credentialPath(kind, env);
  if (!file || !fs.existsSync(file)) {
    throw new Error(`Thiếu chứng chỉ MQTT (${kind}): đặt ${CREDENTIALS[kind].env[0]} hoặc MQTT_CREDENTIALS_DIR (không tìm thấy ${file || CREDENTIALS[kind].file})`);
  }
  return fs.readFileSync(file);
}

/** TLS options for mqtt.connect(); this server's own certificate only. */
function tlsOptions(protocol) {
  if (protocol !== 'mqtts' && protocol !== 'wss') return {};
  return {
    ca: readCredential('ca'),
    cert: readCredential('cert'),
    key: readCredential('key'),
    rejectUnauthorized: true,
  };
}

// Same canonical form as canonicalizePayloadValue() in MqttBroker1885.js.
function canonicalize(value) {
  if (Array.isArray(value)) return '[' + value.map(canonicalize).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort()
      .map((key) => JSON.stringify(key) + ':' + canonicalize(value[key])).join(',') + '}';
  }
  return JSON.stringify(value);
}

/**
 * Adds replay metadata and the HMAC signature to a JSON object payload.
 * Other payloads are returned unchanged (the broker fingerprints them by hash).
 */
function protectPayload(payload, clientId) {
  let object = payload;
  if (typeof payload === 'string') {
    try { object = JSON.parse(payload); } catch (e) { return payload; }
  }
  if (!object || typeof object !== 'object' || Array.isArray(object)) {
    return typeof payload === 'string' ? payload : JSON.stringify(payload);
  }

  const { signature, keyId, ...body } = object;
  if (process.env.MQTT_REPLAY_PROTECTION !== 'false') {
    body.timestamp = Date.now();
    body.nonce = randomUUID();
  }
  const secret = process.env.MQTT_HMAC_SECRET;
  if (secret) {
    // The broker removes "signature" and "keyId" before computing the HMAC,
    // so sign first and add both fields afterwards.
    const signatureHex = createHmac('sha256', secret).update(canonicalize(body)).digest('hex');
    body.keyId = process.env.MQTT_HMAC_KEY_ID || clientId;
    body.signature = signatureHex;
  }
  return JSON.stringify(body);
}

/** CONNACK codes that will not succeed on retry (v3.1.1: 4/5, v5: 134/135). */
function isCredentialRejection(error) {
  return !!error && [4, 5, 134, 135].includes(error.code);
}

module.exports = { tlsOptions, credentialPath, protectPayload, canonicalize, isCredentialRejection };
