'use strict';
const fs = require('fs');
const path = require('path');
const https = require('https');
const crypto = require('crypto');
const { mesh, credentials } = require('./shared.js');
const { createRenewalPolicy, schedule } = require('./renewalPolicy.js');
const { createRenewalStore } = require('./renewalStore.js');

const { ServiceError } = mesh;

/**
 * Renewal gateway of the broker: the authenticated API that MQTT clients
 * (ESP devices, backend services) call to renew their OWN certificate.
 *
 * Authentication = the client's current MQTT certificate, over mutual TLS with
 * the MQTT CA (the same trust as the broker port). Node verifies the chain and
 * the validity dates; then certPolicy (registry) decides as for an MQTT
 * connect: current certificate, or the predecessor in its grace period (only to
 * replay the renewal that produced the current one), never a revoked or
 * superseded certificate. The caller's identity is the certificate CN.
 *
 *   GET  /v1/self/renewal   schedule + policy: { notAfter, renewAfter, renewNow, rotateKey, ... }
 *   POST /v1/self/renew     { requestId, publicKey + pop | csr | (nothing: same key), includeCaChain? }
 *   POST /v1/self/report    { state: staged | switched | failed, error? }
 *   POST /v1/self/recover   like renew, for an EXPIRED certificate that an admin
 *                           ticket names (exact fingerprint); see verifyRecoveryPeer
 *
 * The gateway never sees a private key: ESP devices send a raw public key with
 * a proof of possession (packages/mqtt-credentials verifyRenewalPop), backends
 * a CSR. The PKI signs (scope pki:renew, as service identity "mqtt_broker"),
 * then the registry registers the new fingerprint with the old one in grace.
 * HMAC message keys and Ascon keys are not touched by a renewal.
 */
const REQUEST_ID = credentials.RENEWAL_REQUEST_ID;
const REPORT_STATES = ['staged', 'switched', 'failed'];

function bad(message, code = 'invalid_input') { return new ServiceError(400, code, message); }

function toPem(raw) {
  return credentials.toPem(Buffer.from(raw), 'CERTIFICATE');
}

function createRenewalService({ registry, brokerDir, pki, policy, store, caCertificates = [], now = () => Date.now(), log = console }) {
  const pol = policy || createRenewalPolicy({ brokerDir, log });
  const st = store || createRenewalStore({ dir: path.join(brokerDir, 'registry-data'), now, log });
  const cas = caCertificates.map((pem) => new crypto.X509Certificate(pem));

  /** peer: { clientId, certificatePem, fingerprint256, notAfter } from the TLS socket. */
  function authorize(peer, { allowPrevious }) {
    const verdict = registry.evaluateClient(peer.clientId, { fingerprint256: peer.fingerprint256, subjectCN: peer.clientId });
    if (!verdict.ok) throw new ServiceError(403, verdict.reason, 'Certificate not accepted for ' + peer.clientId + ': ' + verdict.reason + '.');
    if (verdict.reason === 'previous_in_grace' && !allowPrevious) {
      throw new ServiceError(409, 'already_renewed', 'This certificate was already replaced; connect with the new certificate.');
    }
    return verdict;
  }

  function status(peer) {
    const verdict = authorize(peer, { allowPrevious: true });
    const p = pol.forClient(peer.clientId, verdict.entry);
    const state = st.get(peer.clientId) || { state: 'ok' };
    const sched = schedule(Date.parse(peer.notAfter), p, now());
    const replaced = verdict.reason === 'previous_in_grace';
    return {
      clientId: peer.clientId,
      kind: p.kind,
      fingerprint256: peer.fingerprint256,
      notAfter: peer.notAfter,
      renewAfter: sched.renewAfter,
      daysLeft: sched.daysLeft,
      // Admin request or within renewBeforeDays; a replaced certificate only replays.
      renewNow: !replaced && (sched.due || Boolean(state.requested)),
      replaced,
      currentFingerprint256: verdict.entry ? verdict.entry.fingerprint256 || null : null,
      rotateKey: state.requested && state.requested.rotateKey != null ? state.requested.rotateKey : p.rotateKey,
      allowSameKey: p.allowSameKey,
      renewBeforeDays: p.renewBeforeDays,
      graceDays: p.graceDays,
      checkIntervalHours: p.checkIntervalHours,
      retryMinMinutes: p.retryMinMinutes,
      retryMaxMinutes: p.retryMaxMinutes,
      state: state.state,
    };
  }

  function validateBody(body) {
    const requestId = body.requestId;
    if (typeof requestId !== 'string' || !REQUEST_ID.test(requestId)) throw bad('requestId must be 8-64 letters, digits, _ or -.');
    const hasRaw = body.publicKey != null || body.pop != null;
    if (hasRaw && body.csr != null) throw bad('Send either publicKey + pop or csr, not both.');
    if (hasRaw && (typeof body.publicKey !== 'string' || typeof body.pop !== 'string' || body.publicKey.length > 120 || body.pop.length > 120)) {
      throw bad('publicKey and pop must be base64 strings.');
    }
    if (body.csr != null && (typeof body.csr !== 'string' || body.csr.length > 4096)) throw bad('csr must be a PEM CERTIFICATE REQUEST.');
    return { requestId, mode: hasRaw ? 'raw' : body.csr ? 'csr' : 'same_key' };
  }

  function checkIssued(issued, clientId, expectedKeyFingerprint) {
    const cert = new crypto.X509Certificate(issued.certificate);
    if (cert.subject !== 'CN=' + clientId) throw new ServiceError(502, 'pki_invalid_response', 'PKI returned a certificate for another subject.');
    if (expectedKeyFingerprint && credentials.publicKeyFingerprint(cert.publicKey) !== expectedKeyFingerprint) {
      throw new ServiceError(502, 'pki_invalid_response', 'PKI returned a certificate for another key.');
    }
    const signer = credentials.splitPemCertificates(issued.caChain)[0];
    if (!signer || !cert.verify(new crypto.X509Certificate(signer).publicKey)) throw new ServiceError(502, 'pki_invalid_response', 'Certificate does not verify with the CA chain.');
    if (cas.length && !cas.some((ca) => { try { return cert.checkIssued(ca) && cert.verify(ca.publicKey); } catch (_) { return false; } })) {
      throw new ServiceError(502, 'pki_invalid_response', 'Certificate is not issued by a CA this broker trusts.');
    }
    return cert;
  }

  async function issue(peer, body, { recovery, verdict }) {
    const { requestId, mode } = validateBody(body);
    const clientId = peer.clientId;
    const entry = verdict.entry;
    const p = pol.forClient(clientId, entry);
    const state = st.get(clientId) || {};
    if (verdict.reason === 'previous_in_grace' && state.lastRequestId !== requestId) {
      throw new ServiceError(409, 'already_renewed', 'This certificate was already replaced; only the same requestId can be replayed.');
    }
    if (mode === 'same_key' && !p.allowSameKey && !recovery) throw bad('This client must rotate its key (send publicKey + pop or a CSR).', 'rotation_required');

    let expectedKey = null;
    if (mode === 'same_key') expectedKey = credentials.certificatePublicKeyFingerprint(peer.certificatePem);
    else if (mode === 'raw') {
      try { expectedKey = credentials.publicKeyFingerprint(credentials.verifyRenewalPop({ clientId, requestId, publicKey: body.publicKey, pop: body.pop })); } catch (e) { throw bad(e.message, 'invalid_proof'); }
    } else {
      try { expectedKey = credentials.csrPublicKeyFingerprint(body.csr); } catch (e) { throw bad('Invalid CSR: ' + e.message, 'invalid_csr'); }
    }

    if (!pki) throw new ServiceError(503, 'pki_not_configured', 'Certificate renewal is not configured on this broker.');
    st.markAttempt(clientId, { requestId, fromFingerprint256: peer.fingerprint256 });
    let issued;
    try {
      issued = await pki.renew({
        clientId, currentCertificate: peer.certificatePem, profile: p.kind, validityDays: p.validityDays == null ? undefined : p.validityDays,
        csr: mode === 'csr' ? body.csr : undefined,
        publicKey: mode === 'raw' ? body.publicKey : undefined,
        pop: mode === 'raw' ? body.pop : undefined,
        popRequestId: mode === 'raw' ? requestId : undefined,
        recovery: Boolean(recovery),
      }, { idempotencyKey: 'gw:' + clientId + ':' + requestId });
    } catch (e) {
      st.markFailed(clientId, { code: e.code || 'pki_error', message: e.message });
      throw e;
    }
    const cert = checkIssued(issued, clientId, expectedKey);
    const fingerprint256 = cert.fingerprint256.toUpperCase();
    const current = entry && entry.fingerprint256 ? String(entry.fingerprint256).toUpperCase() : null;
    // Retry of a renewal whose answer was lost: the new certificate is already current.
    const replay = current === fingerprint256;
    const graceSeconds = recovery ? 0 : p.graceDays * 86400;
    let reg;
    try {
      reg = registry.registerClient({
        clientId,
        fingerprint256,
        source: entry && entry.source ? entry.source : 'renewal',
        generation: entry && Number.isInteger(entry.generation) ? entry.generation + (replay ? 0 : 1) : null,
        kind: p.kind,
        notAfter: new Date(cert.validTo).toISOString(),
        replaceFingerprint256: !replay && current ? current : undefined,
        legacyPreviousFingerprint256: !current ? peer.fingerprint256 : undefined,
        graceSeconds,
      });
    } catch (e) {
      st.markFailed(clientId, { code: e.code || 'register_failed', message: e.message });
      throw e;
    }
    const out = {
      status: 'issued',
      clientId,
      operation: issued.operation || (mode === 'same_key' ? 'renew' : 'rotate'),
      certificate: issued.certificate,
      fingerprint256,
      serial: issued.serial,
      notAfter: new Date(cert.validTo).toISOString(),
      graceUntil: reg.previousValidUntil || null,
      renewAfter: schedule(Date.parse(cert.validTo), p, now()).renewAfter,
    };
    if (body.includeCaChain) out.caChain = issued.caChain;
    if (!replay) {
      st.markIssued(clientId, {
        fingerprint256, previousFingerprint256: peer.fingerprint256, notAfter: out.notAfter, serial: issued.serial,
        operation: out.operation, graceUntil: out.graceUntil, kind: p.kind, recovery: Boolean(recovery),
      });
    }
    log.info && log.info('[renewal] ' + clientId + ' ' + out.operation + (recovery ? ' (recovery)' : '') + (replay ? ' (replay)' : '') + ' -> ' + fingerprint256 + ', grace until ' + out.graceUntil);
    return out;
  }

  async function renew(peer, body = {}) {
    const verdict = authorize(peer, { allowPrevious: true });
    return issue(peer, body, { recovery: false, verdict });
  }

  /**
   * Recovery of an EXPIRED certificate. TLS still proves possession of its key
   * (CertificateVerify) and the chain is verified here; only the expiry is
   * tolerated, and only for the exact fingerprint of an unexpired, unused admin
   * ticket, for the certificate currently registered, never a revoked one. The
   * PKI checks its own recovery window (PKI_MAX_RECOVERY_DAYS).
   */
  async function recover(peer, body = {}) {
    const state = st.get(peer.clientId) || {};
    const ticket = state.recoveryTicket;
    if (!ticket || ticket.usedAt || !(Date.parse(ticket.expiresAt) > now()) || String(ticket.fingerprint256).toUpperCase() !== peer.fingerprint256) {
      throw new ServiceError(403, 'no_recovery_ticket', 'No valid recovery ticket for this certificate; ask an administrator.');
    }
    const verdict = registry.evaluateClient(peer.clientId, { fingerprint256: peer.fingerprint256, subjectCN: peer.clientId });
    if (!verdict.ok || verdict.reason === 'previous_in_grace') throw new ServiceError(403, verdict.reason || 'not_current', 'Only the registered certificate can be recovered.');
    const out = await issue(peer, body, { recovery: true, verdict });
    st.useRecoveryTicket(peer.clientId);
    return out;
  }

  function report(peer, body = {}) {
    authorize(peer, { allowPrevious: true });
    if (!REPORT_STATES.includes(body.state)) throw bad('state must be one of ' + REPORT_STATES.join(', ') + '.');
    const error = body.error == null ? null : String(body.error).slice(0, 160);
    st.markReported(peer.clientId, { state: body.state, error });
    return { ok: true };
  }

  // ---- called by the broker / registry API ----------------------------------
  /** After every successful MQTT authentication (MqttBroker1885.js). */
  function onAuthenticated({ clientId, fingerprint256, notAfter, reason }) {
    if (!fingerprint256) return;
    try {
      st.noteSeen(clientId, { fingerprint256, notAfter, reason });
      if (reason === 'current') {
        const retired = registry.retirePrevious(clientId, fingerprint256);
        if (retired) st.markSwitched(clientId, { fingerprint256, retiredFingerprint256: retired });
      }
    } catch (e) {
      log.warn && log.warn('[renewal] onAuthenticated ' + clientId + ': ' + e.message);
    }
  }

  /** Periodic: grace periods that ended without a switch. */
  function sweep() {
    for (const item of registry.expireGracePeriods()) {
      st.markGraceExpired(item.clientId, { retiredFingerprint256: item.retiredFingerprint256 });
      log.warn && log.warn('[renewal] grace period of ' + item.clientId + ' ended; ' + item.retiredFingerprint256 + ' no longer accepted');
    }
  }

  function requestRenewal(clientId, { by, rotateKey = null } = {}) {
    const snap = registry.getClient(clientId);
    if (!snap.exists) throw new ServiceError(404, 'unknown_client', clientId + ' has no registered certificate.');
    if (rotateKey != null && typeof rotateKey !== 'boolean') throw bad('rotateKey must be true or false.');
    return st.markRequested(clientId, { by, rotateKey });
  }

  function issueRecoveryTicket(clientId, { by, ttlHours = null, fingerprint256 = null } = {}) {
    const snap = registry.getClient(clientId);
    if (!snap.exists || !snap.fingerprint256) throw new ServiceError(404, 'unknown_client', clientId + ' has no registered certificate.');
    const fp = String(fingerprint256 || snap.fingerprint256).toUpperCase();
    if (fp !== String(snap.fingerprint256).toUpperCase()) throw bad('Only the registered certificate can be recovered.');
    if ((snap.revokedFingerprints || []).map((f) => String(f).toUpperCase()).includes(fp)) throw new ServiceError(409, 'certificate_revoked', 'A revoked certificate cannot be recovered.');
    const p = pol.forClient(clientId, { kind: snap.kind });
    const hours = ttlHours == null ? p.recoveryTicketHours : Number(ttlHours);
    if (!Number.isInteger(hours) || hours < 1 || hours > 720) throw bad('ttlHours must be 1-720.');
    const ticket = { fingerprint256: fp, expiresAt: new Date(now() + hours * 3600000).toISOString(), createdBy: String(by || 'admin').slice(0, 64), createdAt: new Date(now()).toISOString() };
    st.setRecoveryTicket(clientId, ticket);
    return Object.assign({ clientId }, ticket);
  }

  /** State for web_manager / admin: registry entries + renewal state + schedule. */
  function overview({ since = 0 } = {}) {
    const entries = registry.listClients({});
    const states = st.all();
    const t = now();
    const clients = entries.map((e) => {
      const p = pol.forClient(e.clientId, e);
      const s = states[e.clientId] || {};
      const notAfter = e.notAfter || s.currentNotAfter || null;
      const sched = schedule(Date.parse(notAfter || ''), p, t);
      let state = s.state || 'ok';
      if (sched.expired) state = s.recoveryTicket && !s.recoveryTicket.usedAt ? 'recovery_pending' : 'expired';
      else if (state === 'ok' && sched.due) state = 'due';
      return {
        clientId: e.clientId, kind: p.kind, fingerprint256: e.fingerprint256, notAfter, renewAfter: sched.renewAfter, daysLeft: sched.daysLeft,
        previousFingerprint256: e.previousFingerprint256, previousValidUntil: e.previousValidUntil, state,
        lastSeenAt: s.lastSeenAt || null, lastError: s.lastError || null, reported: s.reported || null, requested: s.requested || null,
        issued: s.issued || null, switchedAt: s.switchedAt || null, attempts: s.attempts || 0,
        recoveryTicket: s.recoveryTicket ? { expiresAt: s.recoveryTicket.expiresAt, usedAt: s.recoveryTicket.usedAt || null } : null,
      };
    });
    return Object.assign({ clients }, st.since(Number(since) || 0));
  }

  return { status, renew, recover, report, onAuthenticated, sweep, requestRenewal, issueRecoveryTicket, overview, store: st, policy: pol };
}

// ---- HTTPS transport ------------------------------------------------------------
function peerOf(socket) {
  const cert = socket.getPeerCertificate(false);
  if (!cert || !cert.raw) return null;
  return {
    clientId: cert.subject && typeof cert.subject.CN === 'string' ? cert.subject.CN : null,
    certificatePem: toPem(cert.raw),
    fingerprint256: String(cert.fingerprint256 || '').toUpperCase(),
    notAfter: new Date(cert.valid_to).toISOString(),
  };
}

/**
 * Chain check for /v1/self/recover, where Node reported CERT_HAS_EXPIRED:
 * the leaf must still be signed by one of the trusted CAs and be a P-256
 * client certificate. Any other TLS error is refused.
 */
function verifyRecoveryPeer(socket, cas) {
  if (socket.authorizationError !== 'CERT_HAS_EXPIRED') return null;
  const peer = peerOf(socket);
  if (!peer || !peer.clientId) return null;
  const x509 = new crypto.X509Certificate(peer.certificatePem);
  const key = x509.publicKey;
  if (key.asymmetricKeyType !== 'ec' || (key.asymmetricKeyDetails || {}).namedCurve !== 'prime256v1') return null;
  const ok = cas.some((ca) => { try { return x509.checkIssued(ca) && x509.verify(ca.publicKey); } catch (_) { return false; } });
  return ok ? peer : null;
}

function createRenewalServer({ service, tls, enableRecovery = false, maxBodyBytes = 8192, log = console }) {
  const cas = credentials.splitPemCertificates(String(tls.ca)).map((pem) => new crypto.X509Certificate(pem));
  const routes = {
    'GET /v1/self/renewal': (peer) => service.status(peer),
    'POST /v1/self/renew': (peer, body) => service.renew(peer, body),
    'POST /v1/self/report': (peer, body) => service.report(peer, body),
    'POST /v1/self/recover': (peer, body) => service.recover(peer, body),
  };
  return https.createServer({
    key: tls.key, cert: tls.cert, ca: tls.ca,
    requestCert: true,
    // Checked per request below: authorized peers everywhere, an expired one
    // only on /v1/self/recover (when enabled). Never an unverified chain.
    rejectUnauthorized: false,
    minVersion: 'TLSv1.2',
    ecdhCurve: 'prime256v1',
  }, (req, res) => {
    const send = (status, body) => {
      if (res.headersSent) return;
      const payload = JSON.stringify(body);
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(payload), Connection: 'close' });
      res.end(payload);
    };
    const url = new URL(req.url, 'https://gateway.local');
    const key = req.method + ' ' + url.pathname;
    const handler = routes[key];
    if (!handler) return send(404, { error: { code: 'not_found', message: 'No such endpoint.' } });
    let peer = null;
    if (req.socket.authorized) peer = peerOf(req.socket);
    else if (enableRecovery && key === 'POST /v1/self/recover') peer = verifyRecoveryPeer(req.socket, cas);
    if (!peer || !peer.clientId) {
      log.warn && log.warn('[renewal] refused ' + key + ': ' + (req.socket.authorizationError || 'no client certificate'));
      return send(401, { error: { code: 'unauthenticated', message: 'A valid client certificate is required (' + (req.socket.authorizationError || 'none') + ').' } });
    }
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > maxBodyBytes) { send(413, { error: { code: 'payload_too_large', message: 'Request body too large.' } }); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', async () => {
      if (size > maxBodyBytes) return;
      let body = {};
      if (size) {
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch (_) { return send(400, { error: { code: 'invalid_json', message: 'Body must be JSON.' } }); }
      }
      try {
        send(200, await handler(peer, body));
      } catch (e) {
        if (e instanceof ServiceError || (Number.isInteger(e.status) && e.code)) {
          if (e.status >= 400) log.info && log.info('[renewal] ' + peer.clientId + ' ' + key + ' -> ' + e.status + ' ' + e.code);
          const status = e.status === 0 ? 503 : e.status;
          return send(status, { error: { code: e.code, message: e.message, retryable: status >= 500 || status === 429 } });
        }
        log.error && log.error('[renewal] ' + key + ' failed:', e);
        send(500, { error: { code: 'internal', message: 'Internal error.', retryable: true } });
      }
    });
  });
}

/**
 * The renewal service always runs (it retires a predecessor certificate as soon
 * as its client connects with the new one, also after a rotate made through
 * web_manager); the HTTPS gateway only with BROKER_RENEWAL_PORT.
 *
 * From the environment (broker host only):
 *   BROKER_RENEWAL_PORT                 HTTPS port of the gateway (unset = off), e.g. 8884
 *   BROKER_RENEWAL_TLS_CERT / _KEY      server identity seen by MQTT clients (default certs/server.crt / .key)
 *   BROKER_RENEWAL_CA                   MQTT client CA(s) (default certs/ca.crt)
 *   BROKER_RENEWAL_RECOVERY=true        accept expired certificates named by an admin recovery ticket
 *   BROKER_PKI_URL                      PKI service (https://), scope pki:renew for this broker
 *   BROKER_SERVICE_TLS_CA / _CERT / _KEY  service identity of the broker (CN mqtt_broker) towards the PKI
 */
function startRenewalFromEnv({ registry, brokerDir, env = process.env, log = console }) {
  const port = Number(env.BROKER_RENEWAL_PORT || 0);
  if (!port) return { server: null, service: createRenewalService({ registry, brokerDir, pki: null, log }) };
  if (!env.BROKER_PKI_URL) throw new Error('BROKER_PKI_URL is not configured.');
  const serviceTls = mesh.loadTls({ caFile: env.BROKER_SERVICE_TLS_CA, certFile: env.BROKER_SERVICE_TLS_CERT, keyFile: env.BROKER_SERVICE_TLS_KEY }, 'BROKER_SERVICE_TLS');
  const client = mesh.createServiceClient({ name: 'pki', baseUrl: env.BROKER_PKI_URL, tls: serviceTls, timeoutMs: 15000, retries: 3, log });
  const pki = { renew: (req, { idempotencyKey }) => client.post('/v1/certificates/renew', req, { idempotencyKey }) };
  const certDir = path.join(brokerDir, 'certs');
  const tls = {
    cert: fs.readFileSync(env.BROKER_RENEWAL_TLS_CERT || path.join(certDir, 'server.crt')),
    key: fs.readFileSync(env.BROKER_RENEWAL_TLS_KEY || path.join(certDir, 'server.key')),
    ca: fs.readFileSync(env.BROKER_RENEWAL_CA || path.join(certDir, 'ca.crt')),
  };
  const service = createRenewalService({ registry, brokerDir, pki, caCertificates: credentials.splitPemCertificates(String(tls.ca)), log });
  const server = createRenewalServer({ service, tls, enableRecovery: env.BROKER_RENEWAL_RECOVERY === 'true', log });
  server.listen(port, () => log.log('[renewal] certificate renewal gateway on https://0.0.0.0:' + port + (env.BROKER_RENEWAL_RECOVERY === 'true' ? ' (recovery enabled)' : '')));
  return { server, service };
}

module.exports = { createRenewalService, createRenewalServer, startRenewalFromEnv, verifyRecoveryPeer, peerOf };
