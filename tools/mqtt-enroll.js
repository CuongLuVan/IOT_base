#!/usr/bin/env node
'use strict';
/**
 * MQTT client enrolment for one backend instance (mqttClient, AI_server,
 * web_manager, ...). The private key is generated HERE and never leaves this
 * host: only the CSR goes to web_manager, which has it signed by the PKI and
 * registered at the broker. Each concurrently running instance enrols its own
 * --client-id (e.g. iot_data_logger-1, iot_data_logger-2): no shared keys.
 *
 *   node tools/mqtt-enroll.js register --client-id iot_data_logger-1 --dir /etc/iot/mqtt \
 *        --url https://web.example/api --publish 'sensors/+/data' --subscribe 'pub_c/+'
 *   node tools/mqtt-enroll.js renew  --client-id iot_data_logger-1 --dir /etc/iot/mqtt --url ...   (same key)
 *   node tools/mqtt-enroll.js rotate --client-id iot_data_logger-1 --dir /etc/iot/mqtt --url ...   (new key)
 *
 * Authentication: an admin access token in WEB_MANAGER_TOKEN (or --token-file).
 * --ca <pem>: CA that signs web_manager's HTTPS certificate, if not public.
 *
 * Output in --dir (point MQTT_CREDENTIALS_DIR at it): ca.crt, client.crt,
 * client.key (0600). A pending key/CSR is kept until the server answers ACTIVE,
 * so re-running after a network failure resumes the same request (same
 * Idempotency-Key) instead of issuing a second certificate.
 */
const fs = require('fs');
const path = require('path');
const https = require('https');
const crypto = require('crypto');
const credentials = require(path.join(__dirname, '..', 'packages', 'mqtt-credentials'));

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const value = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
      if (key === 'publish' || key === 'subscribe') (out[key] = out[key] || []).push(value);
      else out[key] = value;
    } else out._.push(a);
  }
  return out;
}

function writeAtomic(file, content, mode) {
  const tmp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, content, { mode });
  fs.renameSync(tmp, file);
}

function post(url, body, { token, ca, idempotencyKey }) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = https.request(url, {
      method: url.endsWith('/acl') ? 'PUT' : 'POST',
      ca: ca || undefined,
      timeout: 30000,
      headers: {
        'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload),
        Authorization: 'Bearer ' + token, 'Idempotency-Key': idempotencyKey,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        let data = {};
        try { data = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch (_) { /* keep {} */ }
        resolve({ status: res.statusCode, data });
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end(payload);
  });
}

async function callWithRetry(url, body, opts, attempts = 5) {
  for (let i = 1; ; i++) {
    try {
      const res = await post(url, body, opts);
      if (res.status === 200) return res.data;
      const retryable = res.status >= 500 || res.status === 429 || (res.data && res.data.retryable);
      if (!retryable || i >= attempts) throw Object.assign(new Error((res.data && res.data.error) || 'HTTP ' + res.status), { response: res.data });
    } catch (error) {
      if (error.response || i >= attempts) throw error;
    }
    const delay = Math.min(30000, 1000 * 2 ** (i - 1));
    console.warn('attempt ' + i + ' failed, retrying in ' + delay + ' ms (same Idempotency-Key)');
    await new Promise((r) => setTimeout(r, delay));
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const mode = args._[0];
  if (!['register', 'renew', 'rotate'].includes(mode) || !args['client-id'] || !args.dir || !args.url) {
    console.error('usage: mqtt-enroll.js register|renew|rotate --client-id <id> --dir <folder> --url <https://web/api> [--publish t]... [--subscribe t]... [--ca pem] [--token-file f] [--validity-days n]');
    process.exit(2);
  }
  const clientId = args['client-id'];
  credentials.assertClientId(clientId);
  const dir = path.resolve(args.dir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const token = args['token-file'] ? fs.readFileSync(args['token-file'], 'utf8').trim() : process.env.WEB_MANAGER_TOKEN;
  if (!token) throw new Error('Set WEB_MANAGER_TOKEN or --token-file.');
  const ca = args.ca ? fs.readFileSync(args.ca) : null;
  const files = { key: path.join(dir, 'client.key'), cert: path.join(dir, 'client.crt'), ca: path.join(dir, 'ca.crt'), pending: path.join(dir, 'client.key.pending') };

  let keyPem;
  if (mode === 'renew') {
    keyPem = fs.readFileSync(files.key, 'utf8');
  } else {
    if (mode === 'register' && fs.existsSync(files.key) && fs.existsSync(files.cert)) {
      throw new Error('Already enrolled in ' + dir + '; use renew or rotate.');
    }
    if (fs.existsSync(files.pending)) {
      keyPem = fs.readFileSync(files.pending, 'utf8');
      console.log('resuming with the pending key in ' + files.pending);
    } else {
      keyPem = credentials.privateKeyPem(credentials.generateKeyPair().privateKey);
      writeAtomic(files.pending, keyPem, 0o600);
    }
  }
  const csr = credentials.createCsr(clientId, keyPem);
  // Deterministic: the same pending key -> the same request -> the same Idempotency-Key.
  const idempotencyKey = mode + ':' + clientId + ':' + credentials.csrPublicKeyFingerprint(csr).slice(0, 32) +
    (mode === 'renew' ? ':' + new Date().toISOString().slice(0, 10) : '');

  const base = String(args.url).replace(/\/+$/, '');
  const body = { csr, validity_days: args['validity-days'] ? Number(args['validity-days']) : undefined };
  let url;
  if (mode === 'register') {
    url = base + '/mqtt-clients/register';
    Object.assign(body, { client_id: clientId, kind: 'service', key_mode: 'csr', label: args.label || clientId, acl: { publish: args.publish || [], subscribe: args.subscribe || [] } });
  } else {
    url = base + '/mqtt-clients/' + encodeURIComponent(clientId) + '/' + mode;
  }
  const result = await callWithRetry(url, body, { token, ca, idempotencyKey });
  if (result.status !== 'ACTIVE') throw new Error('Server answered ' + result.status + ' (' + (result.last_error || '') + ').');
  const cert = new crypto.X509Certificate(result.certificate);
  if (credentials.certificatePublicKeyFingerprint(result.certificate) !== credentials.publicKeyFingerprint(crypto.createPublicKey(keyPem))) {
    throw new Error('Returned certificate does not match the local key.');
  }
  writeAtomic(files.ca, result.ca_chain || result.ca_certificate, 0o644);
  writeAtomic(files.cert, result.certificate, 0o644);
  if (mode !== 'renew') fs.renameSync(files.pending, files.key);
  console.log(JSON.stringify({ client_id: clientId, status: result.status, fingerprint256: cert.fingerprint256, not_after: result.not_after, dir }, null, 2));
  console.log('Restart / reload the service so it connects with the new certificate.');
}

main().catch((error) => {
  console.error('mqtt-enroll failed: ' + error.message);
  process.exit(1);
});
