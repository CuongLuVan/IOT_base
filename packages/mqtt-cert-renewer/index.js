'use strict';
/**
 * Automatic renewal of a backend's OWN MQTT client certificate (mqttClient,
 * web_manager, contex_ai backend; AI_server has the Python twin
 * AI_server/mqtt_cert_renewer.py). Each module runs it with its own files in
 * its own folder: nothing is shared between modules or hosts.
 *
 *   const renewer = createCertRenewer({
 *     clientId: 'iot_context',
 *     files: { ca: '/etc/iot/mqtt/ca.crt', cert: '/etc/iot/mqtt/client.crt', key: '/etc/iot/mqtt/client.key' },
 *     gatewayUrl: 'https://broker.example:8884',      // broker renewal gateway (MQTT_RENEWAL_URL)
 *     onRenewed: async (creds) => reconnectMqtt(creds), // {ca, cert, key} Buffers
 *   });
 *   renewer.start();
 *
 * Flow (every checkIntervalHours, from the gateway's policy):
 *   GET  /v1/self/renewal  (mTLS with the current certificate) -> renewNow / rotateKey
 *   POST /v1/self/renew    CSR of a NEW key (rotate) or nothing (same key)
 *   write the new files, call onRenewed (the module reconnects), report the result.
 * The gateway unreachable: the local schedule (renewBeforeDays) still decides,
 * and every failure is retried with exponential backoff + jitter.
 *
 * Crash / power-loss safety, in this order:
 *   1. renewal-pending.json (0600, fsync) holds the request id and the NEW key
 *      before anything is sent: a restart replays the same request and gets the
 *      same certificate (gateway + PKI are idempotent by request id).
 *   2. client.crt.new / client.key.new written and fsync'ed.
 *   3. the current pair is copied to client.crt.prev / client.key.prev.
 *   4. key.new -> key, crt.new -> crt (rename), directory fsync, pending removed.
 *   The new pair is only received after the broker registered it, so it is
 *   never rolled back; .prev keeps the old pair for the operator.
 * loadCredentials() always returns a MATCHING cert/key pair: if a crash left
 * them mismatched it repairs them from .new / pending / .prev. The old key is
 * never deleted before the new pair is on disk.
 *
 * This only concerns the TLS certificate / private key. The HMAC message key
 * (MQTT_HMAC_SECRET) and Ascon keys are separate and are not changed.
 */
const fs = require('fs');
const path = require('path');
const https = require('https');
const crypto = require('crypto');
const credentials = loadCredentials();

function loadCredentials() {
  try { return require('iot-mqtt-credentials'); } catch (e) {
    if (e.code !== 'MODULE_NOT_FOUND') throw e;
    return require(path.join(__dirname, '..', 'mqtt-credentials'));
  }
}

const HOUR = 3600000;
const DAY = 24 * HOUR;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- files ---------------------------------------------------------------------
function fsyncDir(dir) {
  try {
    const fd = fs.openSync(dir, 'r');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  } catch (_) { /* not supported on Windows: rename is still atomic */ }
}

function writeDurable(file, content, mode = 0o600) {
  const tmp = file + '.' + process.pid + '.' + crypto.randomBytes(4).toString('hex') + '.tmp';
  const fd = fs.openSync(tmp, 'w', mode);
  try {
    fs.writeSync(fd, content);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
  fsyncDir(path.dirname(file));
}

const readIf = (file) => { try { return fs.readFileSync(file); } catch (e) { if (e.code === 'ENOENT') return null; throw e; } };

function pairInfo(certPem, keyPem, passphrase) {
  if (!certPem || !keyPem) return null;
  try {
    const cert = new crypto.X509Certificate(certPem);
    const key = crypto.createPrivateKey({ key: keyPem, passphrase: passphrase || undefined });
    if (credentials.publicKeyFingerprint(crypto.createPublicKey(key)) !== credentials.publicKeyFingerprint(cert.publicKey)) return null;
    return { cert, notAfter: Date.parse(cert.validTo), notBefore: Date.parse(cert.validFrom), fingerprint256: cert.fingerprint256.toUpperCase() };
  } catch (_) {
    return null;
  }
}

function createCertStore({ files, passphrase = null, log = console }) {
  const f = {
    ca: files.ca, cert: files.cert, key: files.key,
    certNew: files.cert + '.new', keyNew: files.key + '.new',
    certPrev: files.cert + '.prev', keyPrev: files.key + '.prev',
    pending: path.join(path.dirname(files.cert), 'renewal-pending.json'),
    state: path.join(path.dirname(files.cert), 'renewal-state.json'),
  };

  function readPending() {
    const raw = readIf(f.pending);
    if (!raw) return null;
    try { return JSON.parse(raw.toString('utf8')); } catch (e) { log.warn && log.warn('[cert-renewer] pending file unreadable, ignored: ' + e.message); return null; }
  }

  function exportKey(keyObject) {
    const opts = { type: 'pkcs8', format: 'pem' };
    if (passphrase) Object.assign(opts, { cipher: 'aes-256-cbc', passphrase });
    return keyObject.export(opts).toString();
  }

  /** The best matching pair on disk; repairs client.crt / client.key after an interrupted commit. */
  function load() {
    const cert = readIf(f.cert);
    const key = readIf(f.key);
    const pending = readPending();
    const candidates = [
      ['current', cert, key],
      ['new', readIf(f.certNew), readIf(f.keyNew)],
      ['new-cert+current-key', readIf(f.certNew), key],
      ['new-cert+pending-key', readIf(f.certNew) || cert, pending && pending.keyPem ? Buffer.from(pending.keyPem) : null],
      ['current-cert+new-key', cert, readIf(f.keyNew)],
      ['prev', readIf(f.certPrev), readIf(f.keyPrev)],
    ];
    let best = null;
    for (const [name, c, k] of candidates) {
      const info = pairInfo(c, k, passphrase);
      if (!info) continue;
      if (!best || info.notAfter > best.info.notAfter) best = { name, cert: c, key: k, info };
    }
    if (!best) throw new Error('No matching MQTT certificate / private key pair in ' + path.dirname(f.cert));
    if (best.name !== 'current') {
      log.warn && log.warn('[cert-renewer] repairing credentials from "' + best.name + '" (interrupted renewal)');
      commit(best.cert, best.key, { keepPrev: best.name !== 'prev' });
    }
    const ca = readIf(f.ca);
    if (!ca) throw new Error('MQTT CA certificate not found: ' + f.ca);
    return { ca, cert: best.cert, key: best.key, info: best.info };
  }

  function commit(certPem, keyPem, { keepPrev = true } = {}) {
    writeDurable(f.certNew, certPem);
    writeDurable(f.keyNew, keyPem);
    const curCert = readIf(f.cert);
    const curKey = readIf(f.key);
    if (keepPrev && pairInfo(curCert, curKey, passphrase)) {
      writeDurable(f.certPrev, curCert);
      writeDurable(f.keyPrev, curKey);
    }
    fs.renameSync(f.keyNew, f.key);
    fs.renameSync(f.certNew, f.cert);
    fsyncDir(path.dirname(f.cert));
  }

  return {
    files: f,
    load,
    commit,
    exportKey,
    readPending,
    writePending: (value) => writeDurable(f.pending, JSON.stringify(value)),
    clearPending: () => { try { fs.unlinkSync(f.pending); fsyncDir(path.dirname(f.pending)); } catch (e) { if (e.code !== 'ENOENT') throw e; } },
    writeState: (value) => { try { writeDurable(f.state, JSON.stringify(value, null, 1), 0o644); } catch (e) { log.warn && log.warn('[cert-renewer] state not saved: ' + e.message); } },
  };
}

// ---- gateway client ---------------------------------------------------------------
function httpsJson({ url, method, body, ca, cert, key, passphrase, timeoutMs, servername }) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const req = https.request(url, {
      method, ca, cert, key, passphrase: passphrase || undefined, servername, rejectUnauthorized: true, minVersion: 'TLSv1.2', timeout: timeoutMs, agent: false,
      headers: Object.assign({ Accept: 'application/json' }, payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        let parsed = {};
        try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch (_) { parsed = {}; }
        if (res.statusCode >= 200 && res.statusCode < 300) return resolve(parsed);
        const e = parsed.error || {};
        reject(Object.assign(new Error(e.message || 'HTTP ' + res.statusCode), { status: res.statusCode, code: e.code || 'http_' + res.statusCode, retryable: res.statusCode >= 500 || res.statusCode === 429 }));
      });
    });
    req.on('timeout', () => req.destroy(Object.assign(new Error('timeout after ' + timeoutMs + ' ms'), { code: 'ETIMEDOUT' })));
    req.on('error', (e) => reject(Object.assign(e, { status: 0, retryable: true, tls: /certificate|ssl|tls|alert/i.test(e.message) })));
    if (payload) req.write(payload);
    req.end();
  });
}

// ---- renewer --------------------------------------------------------------------------
function createCertRenewer({
  clientId, files, gatewayUrl, serverCa = null, servername = undefined, passphrase = null,
  renewBeforeDays = 30, checkIntervalHours = 12, retryMinMinutes = 5, retryMaxMinutes = 360, rotateKey = null,
  recovery = false, onRenewed = async () => {}, onStatus = () => {}, transport = httpsJson, now = Date.now, random = Math.random, log = console,
}) {
  credentials.assertClientId(clientId);
  if (!gatewayUrl || !/^https:\/\//i.test(gatewayUrl)) throw new Error('MQTT renewal gateway URL must use https://');
  const store = createCertStore({ files, passphrase, log });
  const base = gatewayUrl.replace(/\/+$/, '');
  let timer = null;
  let running = null;
  let failures = 0;
  let policy = { renewBeforeDays, checkIntervalHours, retryMinMinutes, retryMaxMinutes, rotateKey };
  const state = { state: 'idle', notAfter: null, renewAfter: null, lastCheckAt: null, lastError: null, nextCheckAt: null, fingerprint256: null };

  function setState(patch) {
    Object.assign(state, patch);
    store.writeState(Object.assign({ clientId }, state));
    try { onStatus(Object.assign({}, state)); } catch (_) { /* observer errors are not ours */ }
  }

  function call(method, urlPath, body, creds) {
    return transport({
      url: base + urlPath, method, body, ca: serverCa ? fs.readFileSync(serverCa) : creds.ca, cert: creds.cert, key: creds.key,
      passphrase, timeoutMs: 20000, servername,
    });
  }

  function backoffMs() {
    const min = policy.retryMinMinutes * 60000;
    const max = policy.retryMaxMinutes * 60000;
    const d = Math.min(max, min * 2 ** Math.min(Math.max(failures - 1, 0), 16));
    return Math.round(d * (0.75 + random() / 2));
  }

  function schedule(ms) {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => { checkNow().catch(() => {}); }, Math.max(1000, ms));
    if (timer.unref) timer.unref();
    setState({ nextCheckAt: new Date(now() + ms).toISOString() });
  }

  async function renew(creds, { useRecovery = false } = {}) {
    let pending = store.readPending();
    if (pending && pending.fromFingerprint256 && pending.fromFingerprint256 !== creds.info.fingerprint256) pending = null; // stale
    if (!pending) {
      const wantRotate = policy.rotateKey !== false;
      pending = { requestId: crypto.randomBytes(12).toString('base64url'), fromFingerprint256: creds.info.fingerprint256, createdAt: new Date(now()).toISOString(), mode: wantRotate ? 'rotate' : 'renew' };
      if (wantRotate) {
        const keyObject = credentials.generateKeyPair().privateKey;
        pending.keyPem = store.exportKey(keyObject);
        // Kept with the key: a replay must send the very same request.
        pending.csr = credentials.createCsr(clientId, keyObject);
      }
      store.writePending(pending); // BEFORE the request: a restart replays it
    }
    const body = { requestId: pending.requestId };
    if (pending.csr) body.csr = pending.csr;
    setState({ state: 'renewing' });
    const out = await call('POST', useRecovery ? '/v1/self/recover' : '/v1/self/renew', body, creds);
    const newKeyPem = pending.keyPem ? Buffer.from(pending.keyPem) : creds.key;
    const info = pairInfo(Buffer.from(out.certificate), newKeyPem, passphrase);
    if (!info || info.cert.subject !== 'CN=' + clientId) throw Object.assign(new Error('Gateway returned a certificate that does not match the key / clientId.'), { code: 'invalid_response', retryable: true });
    store.commit(Buffer.from(out.certificate), newKeyPem);
    store.clearPending();
    log.info && log.info('[cert-renewer] ' + clientId + ' ' + (out.operation || pending.mode) + ': new certificate valid until ' + out.notAfter + (out.graceUntil ? ', old one accepted until ' + out.graceUntil : ''));
    const fresh = store.load();
    setState({ state: 'issued', notAfter: out.notAfter, fingerprint256: info.fingerprint256, lastError: null });
    // The broker confirmed the new certificate before answering, so the new pair
    // is kept even if this reconnect fails (the module's reconnect loop retries;
    // the old pair stays in .prev for the operator). The broker retires the old
    // certificate when the module connects with the new one.
    try {
      await onRenewed({ ca: fresh.ca, cert: fresh.cert, key: fresh.key, notAfter: out.notAfter, fingerprint256: info.fingerprint256 });
      setState({ state: 'switched' });
      call('POST', '/v1/self/report', { state: 'switched' }, fresh).catch(() => {});
    } catch (e) {
      setState({ state: 'failed', lastError: 'reconnect with the new certificate failed: ' + e.message });
      call('POST', '/v1/self/report', { state: 'failed', error: 'reconnect failed: ' + e.message }, fresh).catch(() => {});
    }
    return out;
  }

  async function tick() {
    const creds = store.load();
    const t = now();
    setState({ notAfter: new Date(creds.info.notAfter).toISOString(), fingerprint256: creds.info.fingerprint256, lastCheckAt: new Date(t).toISOString() });
    const expired = t >= creds.info.notAfter;
    if (expired) {
      setState({ state: 'expired', lastError: 'certificate expired on ' + new Date(creds.info.notAfter).toISOString() });
      log.error && log.error('[cert-renewer] ' + clientId + ': certificate EXPIRED. ' + (recovery ? 'Trying recovery (needs an admin recovery ticket).' : 'Ask an administrator for a recovery ticket or re-enrol.'));
      if (!recovery) return { next: policy.retryMaxMinutes * 60000 };
      await renew(creds, { useRecovery: true });
      return { next: policy.checkIntervalHours * HOUR };
    }
    let renewNow = store.readPending() != null; // an interrupted renewal is always finished
    try {
      const st = await call('GET', '/v1/self/renewal', undefined, creds);
      policy = {
        renewBeforeDays: st.renewBeforeDays || policy.renewBeforeDays,
        checkIntervalHours: st.checkIntervalHours || policy.checkIntervalHours,
        retryMinMinutes: st.retryMinMinutes || policy.retryMinMinutes,
        retryMaxMinutes: st.retryMaxMinutes || policy.retryMaxMinutes,
        rotateKey: rotateKey != null ? rotateKey : st.rotateKey,
      };
      renewNow = renewNow || Boolean(st.renewNow);
      setState({ renewAfter: st.renewAfter, state: renewNow ? 'due' : 'ok' });
      if (st.replaced) {
        // We still present the predecessor: the new pair is on disk if a commit finished.
        log.warn && log.warn('[cert-renewer] gateway reports this certificate as replaced; reloading credentials');
      }
    } catch (e) {
      // Offline: the local schedule decides, the renew attempt below may also fail and be retried.
      const renewAfter = creds.info.notAfter - policy.renewBeforeDays * DAY;
      renewNow = renewNow || t >= renewAfter;
      setState({ renewAfter: new Date(renewAfter).toISOString(), lastError: 'status check failed: ' + e.message });
      if (!renewNow) throw e;
    }
    if (renewNow) await renew(creds);
    return { next: policy.checkIntervalHours * HOUR };
  }

  function checkNow() {
    if (running) return running;
    running = (async () => {
      try {
        const { next } = await tick();
        failures = 0;
        schedule(next);
      } catch (e) {
        failures += 1;
        const retryable = e.retryable !== false && !(e.status >= 400 && e.status < 500 && e.status !== 409 && e.status !== 429);
        const wait = retryable ? backoffMs() : policy.checkIntervalHours * HOUR;
        setState({ state: state.state === 'expired' ? 'expired' : 'failed', lastError: (e.code ? e.code + ': ' : '') + e.message });
        log.warn && log.warn('[cert-renewer] ' + clientId + ' renewal check failed (' + (e.code || e.status || 'error') + '): ' + e.message + '; next try in ' + Math.round(wait / 60000) + ' min');
        schedule(wait);
      } finally {
        running = null;
      }
    })();
    return running;
  }

  return {
    start() { schedule(5000 + Math.round(random() * 25000)); return this; },
    stop() { if (timer) clearTimeout(timer); timer = null; },
    checkNow,
    status: () => Object.assign({}, state),
    loadCredentials: () => store.load(),
    store,
  };
}

/**
 * Renewer configured from the environment of one module (prefix e.g. MQTT_CONTEXT_):
 *   <prefix>RENEWAL_URL (or MQTT_RENEWAL_URL)    https://broker:8884, unset = renewal off
 *   MQTT_RENEWAL_BEFORE_DAYS, MQTT_RENEWAL_CHECK_HOURS, MQTT_RENEWAL_ROTATE_KEY (true|false),
 *   MQTT_RENEWAL_RECOVERY=true, MQTT_RENEWAL_SERVER_CA, MQTT_RENEWAL_SERVERNAME
 */
function renewerFromEnv({ prefix = 'MQTT_', clientId, files, passphrase, onRenewed, onStatus, env = process.env, log = console }) {
  const url = env[prefix + 'RENEWAL_URL'] || env.MQTT_RENEWAL_URL;
  if (!url) return null;
  const num = (name, d) => (env[name] == null || env[name] === '' ? d : Number(env[name]));
  const rotate = env.MQTT_RENEWAL_ROTATE_KEY == null || env.MQTT_RENEWAL_ROTATE_KEY === '' ? null : env.MQTT_RENEWAL_ROTATE_KEY === 'true';
  return createCertRenewer({
    clientId, files, passphrase, onRenewed, onStatus, log, gatewayUrl: url,
    renewBeforeDays: num('MQTT_RENEWAL_BEFORE_DAYS', 30), checkIntervalHours: num('MQTT_RENEWAL_CHECK_HOURS', 12),
    rotateKey: rotate, recovery: env.MQTT_RENEWAL_RECOVERY === 'true',
    serverCa: env.MQTT_RENEWAL_SERVER_CA || null, servername: env.MQTT_RENEWAL_SERVERNAME || undefined,
  });
}

/**
 * onRenewed for an mqtt.js client: puts the new pair into the client's options
 * (and the caller's own options objects) and reconnects; resolves on CONNACK.
 * mqtt.js builds every new TLS stream from client.options, so later automatic
 * reconnects use the new pair too. The current stream is dropped (not end()):
 * mqtt.js reconnects by itself and re-subscribes the session's topics.
 */
function mqttJsReconnect(getClient, { optionsObjects = [], timeoutMs = 30000, log = console } = {}) {
  return (creds) => new Promise((resolve, reject) => {
    const client = getClient();
    if (!client) return resolve();
    for (const o of [client.options, ...optionsObjects]) {
      if (!o) continue;
      o.ca = creds.ca;
      o.cert = creds.cert;
      o.key = creds.key;
    }
    let timer = null;
    const done = (err) => {
      clearTimeout(timer);
      client.removeListener('connect', onConnect);
      if (err) reject(err); else resolve();
    };
    const onConnect = () => done();
    timer = setTimeout(() => done(new Error('no CONNACK within ' + timeoutMs + ' ms with the new certificate')), timeoutMs);
    if (timer.unref) timer.unref();
    client.on('connect', onConnect);
    log.info && log.info('[cert-renewer] reconnecting MQTT with the renewed certificate');
    if (client.connected && client.stream && client.options.reconnectPeriod > 0) client.stream.destroy();
    else client.reconnect();
  });
}

module.exports = { createCertRenewer, createCertStore, renewerFromEnv, mqttJsReconnect, pairInfo, writeDurable, sleep };
