'use strict';
const crypto = require('crypto');
const { credentials } = require('./shared.js');
const { STATUSES, StoreConflict } = require('./store.js');

/**
 * MQTT client provisioning orchestrator (web_manager). It never reads the CA
 * key nor writes broker files: it calls the PKI service (sign / revoke) and the
 * Broker Registry (register / ACL / revoke) over HTTPS + mTLS, and records each
 * step in the provisioning table so that a lost connection between the servers
 * is resumed, never duplicated.
 *
 *   PENDING --sign(PKI, idempotent)--> ISSUED --register(broker, confirmed)--> ACTIVE
 *        \__________________ any step fails __________________/--> FAILED (retryable: resumed)
 *   ACTIVE --revoke / superseded by renew|rotate--> REVOKED
 *
 * Self-renewal: clients also renew through the broker's renewal gateway
 * (mqttBroker/registry/renewalGateway.js) without web_manager in the path. The
 * reconciler imports those renewals from the broker journal (importRenewals) as
 * ACTIVE rows (created_by "self:<clientId>"). A superseded certificate is
 * revoked at the PKI only once the broker no longer accepts it (the client
 * connected with the new one, or the grace period ended).
 *
 * Only ACTIVE is reported as success. Each clientId (service instance, device,
 * user account) has its own certificate and ACL; keys are never shared.
 *
 * Key modes:
 *   csr               the client generated its key and sends only a CSR (backends)
 *   server_generated  web_manager generates the key in memory and hands it over:
 *                     ESP firmware without CSR support (device), and user
 *                     accounts (web_manager keeps the account key as custodian)
 *
 * deps: { store, pki, broker, sealer, hooks, now, log, config }
 *   hooks[kind] = { beforeActivate(row, secrets) -> patch, afterActivate(row), onFailed(row) }
 *   (idempotent; also run when the reconciler resumes a row)
 *   pki.sign(req, {idempotencyKey}), pki.revoke(req)
 *   broker.registerClient(clientId, body, {idempotencyKey}), broker.updateAcl(clientId, body),
 *   broker.revokeClient(clientId, body), broker.getClient(clientId), broker.listClients({source})
 */
const KINDS = { device: 'device', service: 'service', account: 'account' };
const KEY_MODES = { csr: 'csr', serverGenerated: 'server_generated' };
const BROKER_SOURCE = 'provisioning';
const DEFAULTS = {
  maxAttempts: 8,
  retryBaseMs: 30 * 1000,
  retryMaxMs: 30 * 60 * 1000,
  staleMs: 2 * 60 * 1000,
  handoverTtlMs: 30 * 60 * 1000,
  handoverMaxClaims: 3,
  renewGraceSeconds: 24 * 3600,
  rotateGraceSeconds: 3600,
  deviceRotateGraceSeconds: 7 * 24 * 3600,
};
const IN_FLIGHT = [STATUSES.PENDING, STATUSES.ISSUED, STATUSES.FAILED];
const KEY_PATTERN = /^[A-Za-z0-9_.:@-]{8,160}$/;

class ProvisioningError extends Error {
  constructor(status, code, message, { retryable = false, details = null } = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.retryable = retryable;
    this.details = details;
  }
}

const sha256 = (v) => crypto.createHash('sha256').update(String(v)).digest('hex');
const iso = (d) => (d ? new Date(d).toISOString() : null);
const parseJson = (v, fallback = null) => { if (v == null || v === '') return fallback; try { return typeof v === 'string' ? JSON.parse(v) : v; } catch (_) { return fallback; } };

// Same rules as the Broker Registry: '#' only as the last level, '+' only as a whole level.
function validTopicFilter(topic) {
  if (typeof topic !== 'string' || !topic || topic.length > 256 || topic.includes('\u0000')) return false;
  const levels = topic.split('/');
  return levels.every((level, i) => (level.includes('#') ? level === '#' && i === levels.length - 1 : true) &&
    (level.includes('+') ? level === '+' : true));
}

function validateAcl(acl) {
  if (acl == null) return null;
  if (typeof acl !== 'object') throw new ProvisioningError(400, 'invalid_input', 'acl must be {publish: [...], subscribe: [...]}.');
  const out = {};
  for (const action of ['publish', 'subscribe']) {
    const list = acl[action] == null ? [] : acl[action];
    if (!Array.isArray(list) || list.length > 64 || !list.every(validTopicFilter)) {
      throw new ProvisioningError(400, 'invalid_input', 'acl.' + action + ' must be an array of at most 64 valid MQTT topic filters.');
    }
    out[action] = Array.from(new Set(list));
  }
  return out;
}

function createProvisioningService({ store, pki, broker, sealer, hooks = {}, now = () => Date.now(), log = console, config = {} }) {
  const cfg = Object.assign({}, DEFAULTS, config);
  const date = (ms = 0) => new Date(now() + ms);

  // ---- helpers ------------------------------------------------------------
  function profileOf(kind) {
    return kind === KINDS.device ? 'device' : kind === KINDS.account ? 'account' : 'service';
  }

  function secretsOf(row) {
    return row.sealed_secrets ? sealer.unseal(row.sealed_secrets, row.idempotency_key) : {};
  }

  const hooksOf = (row) => hooks[row.kind] || {};

  async function runHook(row, name, ...args) {
    const fn = hooksOf(row)[name];
    if (typeof fn !== 'function') return null;
    return fn(row, ...args);
  }

  function backoff(attempts) {
    return Math.min(cfg.retryMaxMs, cfg.retryBaseMs * 2 ** Math.max(0, attempts - 1));
  }

  function asProvisioningError(error) {
    if (error instanceof ProvisioningError) return error;
    const status = Number.isInteger(error.status) ? error.status : 500;
    const retryable = error.retryable == null ? status === 0 || status >= 500 : Boolean(error.retryable);
    return new ProvisioningError(status === 0 ? 503 : status, error.code || 'upstream_error', error.message, { retryable, details: error.details });
  }

  async function fail(row, error, stage) {
    const e = asProvisioningError(error);
    const attempts = (row.attempts || 0) + 1;
    const retryable = e.retryable && attempts < cfg.maxAttempts;
    const updated = await store.update(row.provisioning_id, {
      status: STATUSES.FAILED,
      attempts,
      retryable: retryable ? 1 : 0,
      failed_stage: stage,
      last_error: (e.code + ': ' + e.message).slice(0, 255),
      next_retry_at: retryable ? date(backoff(attempts)) : null,
      // A final failure releases the clientId for a new operation.
      inflight_client_id: retryable ? row.client_id : null,
    }, { fromStatuses: IN_FLIGHT });
    log.warn && log.warn('[provisioning] ' + row.client_id + ' #' + row.provisioning_id + ' ' + stage + ' failed (' + e.code + ', retryable=' + retryable + '): ' + e.message);
    if (!retryable && updated) {
      try { await runHook(updated, 'onFailed'); } catch (hookError) { log.warn && log.warn('[provisioning] onFailed hook: ' + hookError.message); }
    }
    e.provisioning = updated || row;
    return e;
  }

  // ---- steps --------------------------------------------------------------
  async function signStep(row) {
    const issued = await pki.sign({
      clientId: row.client_id, csr: row.csr_pem, profile: row.profile, validityDays: row.validity_days == null ? undefined : row.validity_days,
    }, { idempotencyKey: 'prov-sign:' + row.idempotency_key });
    // Check what came back before trusting it.
    const cert = new crypto.X509Certificate(issued.certificate);
    if (cert.subject !== 'CN=' + row.client_id) throw new ProvisioningError(502, 'pki_invalid_response', 'Certificate subject does not match the clientId.', { retryable: false });
    if (credentials.certificatePublicKeyFingerprint(issued.certificate) !== credentials.csrPublicKeyFingerprint(row.csr_pem)) {
      throw new ProvisioningError(502, 'pki_invalid_response', 'Certificate key does not match the CSR.', { retryable: false });
    }
    const signer = credentials.splitPemCertificates(issued.caChain)[0];
    if (!signer || !cert.verify(new crypto.X509Certificate(signer).publicKey)) {
      throw new ProvisioningError(502, 'pki_invalid_response', 'Certificate does not verify with the returned CA chain.', { retryable: false });
    }
    if (row.kind === KINDS.device) {
      const problems = credentials.checkEspLimits({ certificate: issued.certificate, caCertificate: issued.trustAnchor });
      if (problems.length) throw new ProvisioningError(422, 'esp_limits', problems.join(' '), { retryable: false });
    }
    const updated = await store.update(row.provisioning_id, {
      status: STATUSES.ISSUED,
      certificate_pem: issued.certificate,
      ca_chain_pem: issued.caChain,
      trust_anchor_pem: issued.trustAnchor || null,
      serial: cert.serialNumber,
      fingerprint256: cert.fingerprint256,
      not_after: new Date(cert.validTo),
      last_error: null,
    }, { fromStatuses: [STATUSES.PENDING, STATUSES.FAILED] });
    if (!updated) throw new ProvisioningError(409, 'state_changed', 'Provisioning row changed concurrently.', { retryable: true });
    return updated;
  }

  async function activateStep(row) {
    let current = row;
    const secrets = secretsOf(current);
    // Must be idempotent: called again when an activation is resumed.
    const patch = await runHook(current, 'beforeActivate', secrets);
    if (patch && Object.keys(patch).length) current = (await store.update(current.provisioning_id, patch)) || current;
    const acl = parseJson(current.acl_json);
    const response = await broker.registerClient(current.client_id, {
      fingerprint256: current.fingerprint256,
      acl,
      label: current.label || undefined,
      username: secrets.mqttUser || undefined,
      password: secrets.mqttPass || undefined,
      messageAuthKey: secrets.messageAuthKey || undefined,
      source: BROKER_SOURCE,
      generation: current.generation,
      replaceFingerprint256: current.previous_fingerprint256 || undefined,
      graceSeconds: current.previous_fingerprint256 ? current.grace_seconds || 0 : 0,
      kind: current.kind,
      notAfter: current.not_after ? iso(current.not_after) : undefined,
    }, { idempotencyKey: 'prov-broker:' + current.idempotency_key });
    if (!response || response.confirmed !== true || String(response.fingerprint256 || '').toUpperCase() !== current.fingerprint256.toUpperCase()) {
      throw new ProvisioningError(502, 'broker_not_confirmed', 'Broker did not confirm the registration of ' + current.client_id + '.', { retryable: true });
    }
    const active = await store.update(current.provisioning_id, {
      status: STATUSES.ACTIVE,
      inflight_client_id: null,
      retryable: 0,
      acl_synced: 1,
      broker_config_version: response.configVersion || null,
      broker_confirmed_at: date(),
      next_retry_at: null,
      last_error: null,
    }, { fromStatuses: [STATUSES.ISSUED, STATUSES.FAILED] });
    if (!active) throw new ProvisioningError(409, 'state_changed', 'Provisioning row changed concurrently.', { retryable: true });
    try { await supersedePrevious(active); } catch (supersedeError) {
      // The new certificate is ACTIVE; older rows are cleaned up by the reconciler.
      log.warn && log.warn('[provisioning] superseding older rows of ' + active.client_id + ': ' + supersedeError.message);
    }
    try { await runHook(active, 'afterActivate'); } catch (hookError) {
      // ACTIVE stays; the reconciler runs afterActivate again.
      log.warn && log.warn('[provisioning] afterActivate of ' + active.client_id + ': ' + hookError.message);
    }
    log.info && log.info('[provisioning] ' + active.client_id + ' ACTIVE (generation ' + active.generation + ', ' + active.fingerprint256 + ')');
    return active;
  }

  /**
   * Older ACTIVE rows become REVOKED (superseded). Their certificate is revoked
   * at the PKI now only when no grace period was granted; otherwise the
   * reconciler does it once the broker has retired it (retiredAtBroker).
   */
  async function supersedePrevious(active) {
    for (const older of await store.listByClient(active.client_id)) {
      if (older.provisioning_id === active.provisioning_id || older.status !== STATUSES.ACTIVE) continue;
      await store.update(older.provisioning_id, { status: STATUSES.REVOKED, revoke_reason: 'superseded', revoked_at: date(), sealed_secrets: null }, { fromStatuses: [STATUSES.ACTIVE] });
      if (!active.grace_seconds) await revokeAtPki(Object.assign({}, older, { revoke_reason: 'superseded' }));
    }
  }

  /** The broker no longer accepts this superseded certificate (not current, not in grace). */
  async function retiredAtBroker(row) {
    const state = await broker.getClient(row.client_id);
    const fp = String(row.fingerprint256 || '').toUpperCase();
    const current = String(state.fingerprint256 || '').toUpperCase();
    const previous = String(state.previousFingerprint256 || '').toUpperCase();
    const inGrace = previous === fp && Date.parse(state.previousValidUntil || '') > now();
    return current !== fp && !inGrace;
  }

  // ---- self-renewals made through the broker gateway -------------------------
  let renewalSeq = 0;

  /**
   * Records renewals made by the clients themselves (broker journal events
   * "issued" / "recovered") as new ACTIVE rows, so the database, the admin page
   * and the reconciler agree with the broker. Idempotent: the row key is
   * self-renew:<clientId>:<fingerprint>.
   */
  async function importRenewals(report) {
    if (typeof broker.listRenewals !== 'function') return;
    let feed;
    try {
      feed = await broker.listRenewals({ since: renewalSeq });
    } catch (e) {
      if (e.status === 404 || e.status === 403) return; // broker without the renewal API / scope
      throw e;
    }
    for (const ev of feed.events || []) {
      if (ev.type !== 'issued' && ev.type !== 'recovered') continue;
      const active = await store.latestActive(ev.clientId);
      if (!active || !ev.fingerprint256) continue;
      const key = 'self-renew:' + ev.clientId + ':' + String(ev.fingerprint256).replace(/:/g, '').slice(0, 64);
      if (await store.findByIdempotencyKey(key)) continue;
      if (String(active.fingerprint256 || '').toUpperCase() !== String(ev.previousFingerprint256 || '').toUpperCase()) {
        report.errors.push({ client_id: ev.clientId, step: 'import_renewal', error: 'renewal from a certificate the database does not know as active (' + ev.previousFingerprint256 + ')' });
        continue;
      }
      const secrets = carriedSecrets(active);
      const row = await store.insert({
        idempotency_key: key,
        client_id: ev.clientId,
        inflight_client_id: null,
        kind: active.kind,
        key_mode: KEY_MODES.csr, // the client kept / generated its key itself
        operation: ev.operation === 'renew' ? 'renew' : 'rotate',
        profile: active.profile,
        status: STATUSES.ACTIVE,
        generation: (active.generation || 1) + 1,
        validity_days: null,
        csr_pem: '',
        serial: ev.serial || null,
        fingerprint256: String(ev.fingerprint256).toUpperCase(),
        not_after: ev.notAfter ? new Date(ev.notAfter) : null,
        previous_fingerprint256: active.fingerprint256,
        grace_seconds: ev.graceUntil ? Math.max(0, Math.round((Date.parse(ev.graceUntil) - Date.parse(ev.at)) / 1000)) : 0,
        acl_json: active.acl_json,
        acl_synced: 1,
        label: active.label,
        metadata_json: active.metadata_json,
        sealed_secrets: Object.keys(secrets).length ? sealer.seal(secrets, key) : null,
        mqtt_microservice_id: active.mqtt_microservice_id || null,
        attempts: 0,
        retryable: 0,
        pki_revoked: 0,
        broker_confirmed_at: ev.at ? new Date(ev.at) : date(),
        created_by: 'self:' + ev.clientId,
      });
      await supersedePrevious(row);
      try { await runHook(row, 'afterActivate'); } catch (e) { log.warn && log.warn('[provisioning] afterActivate of ' + row.client_id + ': ' + e.message); }
      report.imported.push({ client_id: ev.clientId, provisioning_id: row.provisioning_id, fingerprint256: row.fingerprint256, operation: row.operation });
    }
    renewalSeq = feed.seq || renewalSeq;
  }

  async function revokeAtPki(row) {
    if (!row.serial || row.pki_revoked) return true;
    try {
      await pki.revoke({ serial: row.serial, reason: row.revoke_reason || 'unspecified' });
      await store.update(row.provisioning_id, { pki_revoked: 1 });
      return true;
    } catch (error) {
      // The reconciler retries (pki_revoked stays 0); the broker already refuses the certificate.
      log.warn && log.warn('[provisioning] PKI revoke of ' + row.serial + ' deferred: ' + error.message);
      return false;
    }
  }

  /** Runs the remaining steps of a row; resumable from PENDING, ISSUED or FAILED. */
  async function drive(row) {
    let current = row;
    if (current.status === STATUSES.PENDING || (current.status === STATUSES.FAILED && !current.certificate_pem)) {
      try { current = await signStep(current); } catch (error) { throw await fail(current, error, 'sign'); }
    }
    if (current.status === STATUSES.ISSUED || (current.status === STATUSES.FAILED && current.certificate_pem)) {
      try { current = await activateStep(current); } catch (error) { throw await fail(current, error, 'activate'); }
    }
    return current;
  }

  // ---- presentation / handover ---------------------------------------------
  function present(row, { secrets = null, handoverToken = null } = {}) {
    const out = {
      provisioning_id: row.provisioning_id,
      client_id: row.client_id,
      kind: row.kind,
      key_mode: row.key_mode,
      operation: row.operation,
      status: row.status,
      generation: row.generation,
      fingerprint256: row.fingerprint256 || null,
      serial: row.serial || null,
      not_after: iso(row.not_after),
      certificate: row.certificate_pem || null,
      ca_chain: row.ca_chain_pem || null,
      ca_certificate: row.trust_anchor_pem || null,
      acl: parseJson(row.acl_json),
      attempts: row.attempts || 0,
      last_error: row.status === STATUSES.FAILED ? row.last_error : null,
      retryable: row.status === STATUSES.FAILED ? Boolean(row.retryable) : undefined,
      mqtt_microservice_id: row.mqtt_microservice_id || null,
      metadata: parseJson(row.metadata_json),
    };
    if (row.key_mode === KEY_MODES.serverGenerated && row.kind === KINDS.device) {
      out.handover = {
        status: handoverStatus(row),
        expires_at: iso(row.handover_expires_at),
        claims: row.handover_claims || 0,
        max_claims: cfg.handoverMaxClaims,
        token: handoverToken || undefined,
      };
    }
    if (secrets) out.secrets = secrets;
    return out;
  }

  function handoverStatus(row) {
    if (row.handover_confirmed_at) return 'confirmed';
    if (!row.sealed_secrets) return 'closed';
    if (row.handover_expires_at && new Date(row.handover_expires_at).getTime() <= now()) return 'expired';
    if ((row.handover_claims || 0) >= cfg.handoverMaxClaims) return 'exhausted';
    return 'open';
  }

  /**
   * Hands the server-generated key over (counts one claim). Only for an ACTIVE
   * row: a key is never released for a certificate the broker has not accepted.
   * Each release issues a new handover token (the previous one stops working),
   * so the token reaches the requester even when an earlier answer was lost.
   */
  async function releaseSecrets(row, actor) {
    if (row.status !== STATUSES.ACTIVE || row.key_mode !== KEY_MODES.serverGenerated) return null;
    if (row.kind === KINDS.account) return null; // account keys: describeAccount()
    if (actor !== row.created_by) return null;
    if (handoverStatus(row) !== 'open') return null;
    const token = crypto.randomBytes(24).toString('base64url');
    const updated = await store.update(row.provisioning_id, { handover_claims: (row.handover_claims || 0) + 1, handover_hash: sha256(token) }, { fromStatuses: [STATUSES.ACTIVE] });
    if (!updated) return null;
    const s = secretsOf(row);
    log.info && log.info('[provisioning] key handover of ' + row.client_id + ' to ' + actor + ' (claim ' + updated.handover_claims + '/' + cfg.handoverMaxClaims + ')');
    return { secrets: { privateKey: s.privateKey || null, deviceKey: s.deviceKey || null, messageAuthKey: s.messageAuthKey || null }, token };
  }

  /** present() after a possible handover, so the claim counter shown is current. */
  async function presentReleased(row, actor) {
    const released = await releaseSecrets(row, actor);
    if (!released) return present(row);
    const fresh = (await store.get(row.provisioning_id)) || row;
    return present(fresh, { secrets: released.secrets, handoverToken: released.token });
  }

  // ---- operations ------------------------------------------------------------
  function assertKey(idempotencyKey) {
    if (typeof idempotencyKey !== 'string' || !KEY_PATTERN.test(idempotencyKey)) {
      throw new ProvisioningError(400, 'invalid_idempotency_key', 'Idempotency key must be 8-160 safe characters.');
    }
  }

  /** Same idempotency key again: resume (if still in flight) and answer like the first time. */
  async function replay(existing, request, actor) {
    if (existing.client_id !== request.clientId || existing.operation !== request.operation) {
      throw new ProvisioningError(409, 'idempotency_conflict', 'Idempotency key was used for another clientId / operation.');
    }
    let row = existing;
    if (IN_FLIGHT.includes(row.status) && (row.status !== STATUSES.FAILED || row.retryable)) {
      row = await drive(row);
    }
    if (row.status === STATUSES.FAILED) {
      throw new ProvisioningError(502, 'provisioning_failed', row.last_error || 'Provisioning failed.', { retryable: Boolean(row.retryable), details: present(row) });
    }
    return presentReleased(row, actor);
  }

  async function prepareKey({ kind, keyMode, csr, clientId }) {
    if (keyMode === KEY_MODES.csr) {
      if (typeof csr !== 'string') throw new ProvisioningError(400, 'invalid_input', 'csr is required (key_mode csr).');
      let parsed;
      try { parsed = credentials.readCsr(csr); } catch (e) { throw new ProvisioningError(400, 'invalid_csr', 'CSR is not a valid ECDSA P-256 request: ' + e.message); }
      if (!parsed.signatureValid) throw new ProvisioningError(400, 'invalid_csr', 'CSR signature is invalid.');
      return { csrPem: credentials.cleanPem(csr, 'CERTIFICATE REQUEST'), secrets: {} };
    }
    // Server-generated key: only in memory here, sealed in the row until handed over.
    if (!sealer.configured) throw new ProvisioningError(503, 'seal_key_missing', 'PROVISIONING_SEAL_KEY is required for server-generated keys.');
    const { privateKey } = credentials.generateKeyPair();
    const secrets = { privateKey: credentials.privateKeyPem(privateKey) };
    if (kind === KINDS.device) {
      secrets.deviceKey = credentials.toEspDeviceKey(privateKey);
      const problems = credentials.checkEspLimits({ deviceKey: secrets.deviceKey });
      if (problems.length) throw new ProvisioningError(422, 'esp_limits', problems.join(' '));
    }
    return { csrPem: credentials.createCsr(clientId, privateKey), secrets };
  }

  async function insertOperation(row) {
    try {
      return await store.insert(row);
    } catch (error) {
      if (error instanceof StoreConflict && error.code === 'client_busy') {
        throw new ProvisioningError(409, 'client_busy', 'Another provisioning operation for ' + row.client_id + ' is in progress or failed and awaits retry.');
      }
      throw error;
    }
  }

  async function newOperation({ operation, clientId, kind, keyMode, csr, acl, label, idempotencyKey, actor, validityDays, previous, graceSeconds, extraSecrets, metadata, generation }) {
    const { csrPem, secrets } = await prepareKey({ kind, keyMode, csr, clientId });
    Object.assign(secrets, extraSecrets || {});
    const row = {
      idempotency_key: idempotencyKey,
      client_id: clientId,
      inflight_client_id: clientId,
      kind,
      key_mode: keyMode,
      operation,
      profile: profileOf(kind),
      status: STATUSES.PENDING,
      generation,
      validity_days: validityDays == null ? null : validityDays,
      csr_pem: csrPem,
      acl_json: acl ? JSON.stringify(acl) : null,
      acl_synced: 0,
      label: label || null,
      metadata_json: metadata ? JSON.stringify(metadata) : null,
      previous_fingerprint256: previous ? previous.fingerprint256 : null,
      grace_seconds: previous ? graceSeconds : 0,
      sealed_secrets: Object.keys(secrets).length ? sealer.seal(secrets, idempotencyKey) : null,
      attempts: 0,
      retryable: 0,
      pki_revoked: 0,
      created_by: actor,
    };
    if (keyMode === KEY_MODES.serverGenerated && kind === KINDS.device) {
      // Real token issued at the first release (releaseSecrets); unguessable placeholder until then.
      row.handover_hash = sha256(crypto.randomBytes(24).toString('base64url'));
      row.handover_expires_at = date(cfg.handoverTtlMs);
      row.handover_claims = 0;
    }
    const inserted = await insertOperation(row);
    const done = await drive(inserted);
    return presentReleased(done, actor);
  }

  /**
   * Without an idempotency key, the caller's latest register operation of this
   * clientId is resumed / replayed (a repeated form submit after a lost answer),
   * unless it ended (REVOKED, final FAILED).
   */
  async function defaultRegisterKey(clientId, actor) {
    const latest = await store.latest(clientId);
    const resumable = latest && latest.operation === 'register' && latest.created_by === actor &&
      latest.status !== STATUSES.REVOKED && !(latest.status === STATUSES.FAILED && !latest.retryable);
    return resumable ? latest.idempotency_key : 'register:' + clientId + ':' + crypto.randomUUID();
  }

  /**
   * Registers a new clientId. request: { clientId, kind, keyMode, csr?, acl?, label?,
   * idempotencyKey?, actor, validityDays?, legacy: {mqttUser, mqttPass}?, messageAuth: bool, metadata? }
   */
  async function register(request) {
    const { clientId, kind, keyMode, actor } = request;
    try { credentials.assertClientId(clientId); } catch (e) { throw new ProvisioningError(400, 'invalid_input', e.message); }
    if (!KINDS[kind]) throw new ProvisioningError(400, 'invalid_input', 'kind must be device, service or account.');
    if (!Object.values(KEY_MODES).includes(keyMode)) throw new ProvisioningError(400, 'invalid_input', 'key_mode must be csr or server_generated.');
    if (kind === KINDS.service && keyMode !== KEY_MODES.csr) throw new ProvisioningError(400, 'csr_required', 'Backend services must generate their own key and send a CSR.');
    if (!actor) throw new ProvisioningError(400, 'invalid_input', 'actor is required.');
    const idempotencyKey = request.idempotencyKey || await defaultRegisterKey(clientId, actor);
    assertKey(idempotencyKey);
    const acl = validateAcl(request.acl);

    const existing = await store.findByIdempotencyKey(idempotencyKey);
    if (existing) return replay(existing, { clientId, operation: 'register' }, actor);
    if (await store.latestActive(clientId)) {
      throw new ProvisioningError(409, 'already_registered', clientId + ' already has an active certificate; use renew, rotate or revoke.');
    }
    const latest = await store.latest(clientId);
    const extraSecrets = {};
    if (request.messageAuth) extraSecrets.messageAuthKey = crypto.randomBytes(32).toString('hex');
    if (request.legacy && request.legacy.mqttUser) Object.assign(extraSecrets, { mqttUser: request.legacy.mqttUser, mqttPass: request.legacy.mqttPass || '' });
    return newOperation({
      operation: 'register', clientId, kind, keyMode, csr: request.csr, acl, label: request.label, idempotencyKey, actor,
      validityDays: request.validityDays, extraSecrets, metadata: request.metadata, generation: latest ? (latest.generation || 0) + 1 : 1,
    });
  }

  async function requireActive(clientId) {
    const active = await store.latestActive(clientId);
    if (!active) throw new ProvisioningError(404, 'not_active', clientId + ' has no active certificate.');
    if (active.revoke_requested_at) throw new ProvisioningError(409, 'revoking', clientId + ' is being revoked.');
    return active;
  }

  /** New certificate for the SAME key (CSR from the client's existing key). */
  async function renew(clientId, { csr, idempotencyKey, actor, graceSeconds, validityDays }) {
    assertKey(idempotencyKey);
    const existing = await store.findByIdempotencyKey(idempotencyKey);
    if (existing) return replay(existing, { clientId, operation: 'renew' }, actor);
    const active = await requireActive(clientId);
    if (active.key_mode !== KEY_MODES.csr) {
      throw new ProvisioningError(409, 'renew_unsupported', 'Keys handed over by the server are not kept: use rotate to issue a new key.');
    }
    let sameKey = false;
    try { sameKey = credentials.csrPublicKeyFingerprint(csr) === credentials.certificatePublicKeyFingerprint(active.certificate_pem); } catch (e) {
      throw new ProvisioningError(400, 'invalid_csr', 'CSR is not a valid ECDSA P-256 request: ' + e.message);
    }
    if (!sameKey) throw new ProvisioningError(400, 'key_mismatch', 'Renew needs a CSR for the current key; use rotate for a new key.');
    return newOperation({
      operation: 'renew', clientId, kind: active.kind, keyMode: KEY_MODES.csr, csr, acl: parseJson(active.acl_json), label: active.label,
      idempotencyKey, actor, validityDays, previous: active, graceSeconds: graceSeconds == null ? cfg.renewGraceSeconds : graceSeconds,
      extraSecrets: carriedSecrets(active), metadata: parseJson(active.metadata_json), generation: active.generation + 1,
    });
  }

  /** New key + certificate. csr mode: CSR of a NEW key; server_generated: a new key is generated. */
  async function rotate(clientId, { csr, idempotencyKey, actor, graceSeconds, validityDays }) {
    assertKey(idempotencyKey);
    const existing = await store.findByIdempotencyKey(idempotencyKey);
    if (existing) return replay(existing, { clientId, operation: 'rotate' }, actor);
    const active = await requireActive(clientId);
    if (active.key_mode === KEY_MODES.csr) {
      let sameKey;
      try { sameKey = credentials.csrPublicKeyFingerprint(csr) === credentials.certificatePublicKeyFingerprint(active.certificate_pem); } catch (e) {
        throw new ProvisioningError(400, 'invalid_csr', 'CSR is not a valid ECDSA P-256 request: ' + e.message);
      }
      if (sameKey) throw new ProvisioningError(400, 'key_unchanged', 'Rotate needs a CSR for a NEW key; use renew to keep the key.');
    }
    const defaultGrace = active.kind === KINDS.device ? cfg.deviceRotateGraceSeconds : cfg.rotateGraceSeconds;
    return newOperation({
      operation: 'rotate', clientId, kind: active.kind, keyMode: active.key_mode, csr, acl: parseJson(active.acl_json), label: active.label,
      idempotencyKey, actor, validityDays, previous: active, graceSeconds: graceSeconds == null ? defaultGrace : graceSeconds,
      extraSecrets: carriedSecrets(active), metadata: parseJson(active.metadata_json), generation: active.generation + 1,
    });
  }

  // HMAC key / legacy password stay the same across renew / rotate.
  function carriedSecrets(active) {
    const s = secretsOf(active);
    const out = {};
    for (const k of ['messageAuthKey', 'mqttUser', 'mqttPass']) if (s[k]) out[k] = s[k];
    return out;
  }

  /**
   * Revocation: the broker first (deny-list, entries removed, live sessions
   * closed), then the PKI record, then the database. The intent is written
   * before the remote calls so the reconciler finishes an interrupted revoke.
   */
  async function revoke(clientId, { reason = 'unspecified', actor }) {
    const active = await store.latestActive(clientId);
    // Operations still in flight are cancelled: their certificate must not become active.
    for (const row of await store.listByClient(clientId)) {
      if (IN_FLIGHT.includes(row.status)) {
        const cancelled = await store.update(row.provisioning_id, { status: STATUSES.FAILED, retryable: 0, inflight_client_id: null, last_error: 'cancelled: client revoked', revoke_reason: 'cancelled' }, { fromStatuses: IN_FLIGHT });
        if (cancelled) await runHook(cancelled, 'onFailed').catch((e) => log.warn && log.warn('[provisioning] onFailed hook: ' + e.message));
      }
    }
    if (!active) {
      const latest = await store.latest(clientId);
      if (latest && latest.status === STATUSES.REVOKED) return present(latest);
      throw new ProvisioningError(404, 'not_active', clientId + ' has no active certificate.');
    }
    const marked = (await store.update(active.provisioning_id, { revoke_requested_at: date(), revoke_reason: String(reason).slice(0, 64), revoked_by: actor }, { fromStatuses: [STATUSES.ACTIVE] })) || active;
    return finishRevoke(marked);
  }

  async function finishRevoke(row) {
    let result;
    try {
      result = await broker.revokeClient(row.client_id, { reason: row.revoke_reason || 'unspecified' });
    } catch (error) {
      const e = asProvisioningError(error);
      e.message = 'Broker revocation pending (will be retried): ' + e.message;
      throw e;
    }
    if (!result || result.confirmed !== true) {
      throw new ProvisioningError(502, 'broker_not_confirmed', 'Broker did not confirm the revocation of ' + row.client_id + '.', { retryable: true });
    }
    // Certificates in their rotation grace period are deny-listed too.
    const revokedNow = (result.revokedFingerprints || []).map((f) => String(f).toUpperCase());
    for (const other of await store.listByClient(row.client_id)) {
      if (other.status === STATUSES.REVOKED && other.revoke_reason === 'superseded' && other.fingerprint256 && revokedNow.includes(other.fingerprint256.toUpperCase())) {
        await store.update(other.provisioning_id, { revoke_reason: row.revoke_reason || 'revoked' });
      }
    }
    const updated = await store.update(row.provisioning_id, { status: STATUSES.REVOKED, revoked_at: date(), sealed_secrets: null }, { fromStatuses: [STATUSES.ACTIVE] });
    const final = updated || (await store.get(row.provisioning_id));
    await revokeAtPki(final);
    log.info && log.info('[provisioning] ' + row.client_id + ' REVOKED (' + row.revoke_reason + '), ' + (result.disconnected || 0) + ' session(s) closed');
    return Object.assign(present(await store.get(row.provisioning_id)), { disconnected: result.disconnected || 0 });
  }

  /** ACL change: the database holds the desired rule (source of truth), the broker enforces it. */
  async function updateAcl(clientId, acl) {
    const desired = validateAcl(acl);
    const active = await requireActive(clientId);
    const row = await store.update(active.provisioning_id, { acl_json: JSON.stringify(desired), acl_synced: 0 }, { fromStatuses: [STATUSES.ACTIVE] });
    if (!row) throw new ProvisioningError(409, 'state_changed', 'Provisioning row changed concurrently.', { retryable: true });
    const result = await broker.updateAcl(clientId, { publish: desired.publish, subscribe: desired.subscribe, mode: 'replace', source: BROKER_SOURCE });
    if (!result || result.confirmed !== true) throw new ProvisioningError(502, 'broker_not_confirmed', 'Broker did not confirm the ACL of ' + clientId + '.', { retryable: true });
    await store.update(row.provisioning_id, { acl_synced: 1, broker_config_version: result.configVersion || null });
    return present(await store.get(row.provisioning_id));
  }

  async function status(clientId) {
    const latest = await store.latest(clientId);
    if (!latest) throw new ProvisioningError(404, 'not_found', 'No provisioning record for ' + clientId + '.');
    const active = await store.latestActive(clientId);
    return { client_id: clientId, active: active ? present(active) : null, latest: present(latest) };
  }

  async function claimHandover(token, actor) {
    const row = await store.findByHandoverHash(sha256(token || ''));
    if (!row) throw new ProvisioningError(404, 'not_found', 'Unknown handover token.');
    if (row.status !== STATUSES.ACTIVE) throw new ProvisioningError(409, 'not_active', 'The certificate is not active (' + row.status + ').');
    const out = await presentReleased(row, actor);
    if (!out.secrets) throw new ProvisioningError(410, 'handover_closed', 'Key handover is ' + handoverStatus(row) + ' or belongs to another user.');
    return out;
  }

  /** The key was written to the device: wipe it from the server. */
  async function confirmHandover(token, actor) {
    const row = await store.findByHandoverHash(sha256(token || ''));
    if (!row) throw new ProvisioningError(404, 'not_found', 'Unknown handover token.');
    if (actor !== row.created_by) throw new ProvisioningError(403, 'forbidden', 'Only the requester can confirm this handover.');
    await store.update(row.provisioning_id, { handover_confirmed_at: date(), sealed_secrets: wipeKeys(row) });
    return present(await store.get(row.provisioning_id));
  }

  // Keeps only what later renew / rotate operations need (HMAC key, legacy password).
  function wipeKeys(row) {
    const keep = carriedSecrets(row);
    return Object.keys(keep).length ? sealer.seal(keep, row.idempotency_key) : null;
  }

  /** User accounts: web_manager is the custodian of the key (re-download after login). */
  async function describeAccount(clientId, { includeKey = false } = {}) {
    const active = await store.latestActive(clientId);
    if (!active || active.kind !== KINDS.account) return null;
    const out = present(active);
    if (includeKey) out.secrets = { privateKey: secretsOf(active).privateKey || null };
    return out;
  }

  // ---- reconciliation ---------------------------------------------------------
  /**
   * Brings database and broker back in line after partial failures:
   *  1. resumes PENDING / ISSUED rows stuck longer than staleMs and FAILED rows due for retry
   *  2. finishes interrupted revocations
   *  3. ACTIVE rows: re-registers a missing / different broker entry, re-pushes a drifted ACL
   *  4. REVOKED rows: makes sure the broker refuses them; PKI revocations not yet recorded
   *  5. reports broker entries of source "provisioning" unknown to the database (orphans)
   *  6. wipes server-generated keys whose handover expired
   */
  async function reconcile({ removeOrphans = false, limit = 200 } = {}) {
    const report = { resumed: [], failed: [], revoked: [], repaired: [], orphans: [], wiped: [], imported: [], errors: [] };
    // First: renewals the clients made at the broker, so that the repair below
    // never registers an old certificate over a renewed one.
    try { await importRenewals(report); } catch (e) { report.errors.push({ step: 'import_renewals', error: e.message }); }
    const nowMs = now();
    const note = (list, row, extra) => list.push(Object.assign({ client_id: row.client_id, provisioning_id: row.provisioning_id }, extra || {}));

    for (const row of await store.listByStatus(IN_FLIGHT, { limit })) {
      const updatedMs = new Date(row.updated_at || row.created_at || 0).getTime();
      const due = row.status === STATUSES.FAILED
        ? row.retryable && (!row.next_retry_at || new Date(row.next_retry_at).getTime() <= nowMs)
        : nowMs - updatedMs >= cfg.staleMs;
      if (!due) continue;
      try { note(report.resumed, await drive(row), { status: STATUSES.ACTIVE }); } catch (e) { note(report.failed, row, { error: e.message }); }
    }

    const allActive = await store.listByStatus([STATUSES.ACTIVE], { limit: 100000 });
    // One ACTIVE row per clientId: the highest generation. Older ones (a supersede
    // that failed after the new certificate became active) are superseded now,
    // never re-registered.
    const activeById = new Map();
    for (const row of allActive) {
      const current = activeById.get(row.client_id);
      if (!current || row.generation > current.generation) activeById.set(row.client_id, row);
    }
    for (const row of allActive) {
      if (activeById.get(row.client_id) === row) continue;
      try {
        await store.update(row.provisioning_id, { status: STATUSES.REVOKED, revoke_reason: 'superseded', revoked_at: date(), sealed_secrets: null }, { fromStatuses: [STATUSES.ACTIVE] });
        await revokeAtPki(Object.assign({}, row, { revoke_reason: 'superseded' }));
        note(report.repaired, row, { issue: 'superseded' });
      } catch (e) {
        note(report.errors, row, { error: e.message });
      }
    }
    const actives = Array.from(activeById.values());
    for (const row of actives) {
      try {
        if (row.revoke_requested_at) { await finishRevoke(row); note(report.revoked, row); continue; }
        await runHook(row, 'afterActivate');
        const state = await broker.getClient(row.client_id);
        const brokerFp = String(state.fingerprint256 || '').toUpperCase();
        const revokedThere = (state.revokedFingerprints || []).map((f) => String(f).toUpperCase()).includes(row.fingerprint256.toUpperCase());
        if (revokedThere) {
          await store.update(row.provisioning_id, { status: STATUSES.REVOKED, revoke_reason: 'revoked_at_broker', revoked_at: date(), sealed_secrets: null }, { fromStatuses: [STATUSES.ACTIVE] });
          note(report.revoked, row, { reason: 'revoked_at_broker' });
          continue;
        }
        if (state.exists && brokerFp !== row.fingerprint256.toUpperCase() && Number(state.generation) > Number(row.generation)) {
          // Newer certificate at the broker (self-renewal not imported yet): never roll it back.
          note(report.errors, row, { error: 'broker has a newer generation (' + state.generation + '); waiting for the renewal journal' });
          continue;
        }
        if (!state.exists || brokerFp !== row.fingerprint256.toUpperCase()) {
          const s = secretsOf(row);
          const res = await broker.registerClient(row.client_id, {
            fingerprint256: row.fingerprint256, acl: parseJson(row.acl_json), label: row.label || undefined, username: s.mqttUser, password: s.mqttPass,
            messageAuthKey: s.messageAuthKey, source: BROKER_SOURCE, generation: row.generation, force: true,
          }, { idempotencyKey: 'prov-repair:' + row.idempotency_key + ':' + (brokerFp || 'missing').replace(/:/g, '').slice(0, 16) });
          if (res && res.confirmed) {
            await store.update(row.provisioning_id, { broker_config_version: res.configVersion || null, acl_synced: 1 });
            note(report.repaired, row, { issue: state.exists ? 'fingerprint_mismatch' : 'missing_at_broker' });
          }
          continue;
        }
        const desired = parseJson(row.acl_json);
        if (desired) {
          const actual = state.acl || { publish: [], subscribe: [] };
          const same = (a, b) => JSON.stringify([...(a || [])].sort()) === JSON.stringify([...(b || [])].sort());
          if (!row.acl_synced || !same(desired.publish, actual.publish) || !same(desired.subscribe, actual.subscribe)) {
            const res = await broker.updateAcl(row.client_id, { publish: desired.publish, subscribe: desired.subscribe, mode: 'replace', source: BROKER_SOURCE });
            if (res && res.confirmed) {
              await store.update(row.provisioning_id, { acl_synced: 1, broker_config_version: res.configVersion || null });
              note(report.repaired, row, { issue: 'acl_drift' });
            }
          }
        }
        if (handoverStatus(row) === 'expired' && row.kind === KINDS.device) {
          await store.update(row.provisioning_id, { sealed_secrets: wipeKeys(row) });
          note(report.wiped, row);
        }
      } catch (e) {
        note(report.errors, row, { error: e.message });
      }
    }

    for (const row of await store.listByStatus([STATUSES.REVOKED, STATUSES.FAILED], { limit: 100000 })) {
      try {
        if (row.status === STATUSES.REVOKED && row.revoke_reason !== 'superseded' && !activeById.has(row.client_id) && row.fingerprint256) {
          const state = await broker.getClient(row.client_id);
          if (state.exists && String(state.fingerprint256 || '').toUpperCase() === row.fingerprint256.toUpperCase()) {
            await broker.revokeClient(row.client_id, { fingerprint256: row.fingerprint256, reason: row.revoke_reason || 'revoked' });
            note(report.revoked, row, { issue: 'still_registered' });
          }
        }
        // Certificates that never became active (final failure) are revoked at the PKI.
        const abandoned = row.status === STATUSES.FAILED && !row.retryable && row.serial;
        // A superseded certificate only once the broker stopped accepting it.
        if (row.status === STATUSES.REVOKED && row.revoke_reason === 'superseded' && row.serial && !row.pki_revoked && !(await retiredAtBroker(row))) continue;
        if ((row.status === STATUSES.REVOKED || abandoned) && row.serial && !row.pki_revoked) {
          await revokeAtPki(Object.assign({}, row, { revoke_reason: row.revoke_reason || (abandoned ? 'abandoned' : 'revoked') }));
        }
      } catch (e) {
        note(report.errors, row, { error: e.message });
      }
    }

    try {
      const listed = await broker.listClients({ source: BROKER_SOURCE });
      for (const entry of listed.clients || []) {
        const row = activeById.get(entry.clientId);
        if (row && String(entry.fingerprint256 || '').toUpperCase() === row.fingerprint256.toUpperCase()) continue;
        if (row) continue; // fingerprint drift handled above
        report.orphans.push({ client_id: entry.clientId, fingerprint256: entry.fingerprint256 });
        if (removeOrphans) await broker.revokeClient(entry.clientId, { reason: 'orphan' });
      }
    } catch (e) {
      report.errors.push({ step: 'orphans', error: e.message });
    }
    return report;
  }

  // ---- certificate lifetime (admin page) --------------------------------------
  /**
   * Every client certificate known to the broker, with its expiry, renewal
   * state and last error, merged with the database rows (label, kind, device).
   */
  async function certificates() {
    const overview = typeof broker.listRenewals === 'function' ? await broker.listRenewals({ since: 0 }) : { clients: [] };
    const actives = await store.listByStatus([STATUSES.ACTIVE], { limit: 100000 });
    const byId = new Map();
    for (const row of actives) {
      const cur = byId.get(row.client_id);
      if (!cur || row.generation > cur.generation) byId.set(row.client_id, row);
    }
    const out = (overview.clients || []).map((c) => {
      const row = byId.get(c.clientId);
      byId.delete(c.clientId);
      return Object.assign({}, c, {
        label: row ? row.label : null,
        kind: c.kind || (row ? row.kind : null),
        generation: row ? row.generation : null,
        mqtt_microservice_id: row ? row.mqtt_microservice_id || null : null,
        db_fingerprint256: row ? row.fingerprint256 : null,
        in_sync: row ? String(row.fingerprint256).toUpperCase() === String(c.fingerprint256 || '').toUpperCase() : null,
      });
    });
    for (const row of byId.values()) {
      out.push({ clientId: row.client_id, kind: row.kind, label: row.label, notAfter: iso(row.not_after), state: 'missing_at_broker', fingerprint256: row.fingerprint256, generation: row.generation, in_sync: false });
    }
    return { clients: out, seq: overview.seq || 0, events: (overview.events || []).slice(-200) };
  }

  async function requestRenewal(clientId, { actor, rotateKey = null }) {
    if (typeof broker.requestRenewal !== 'function') throw new ProvisioningError(503, 'broker_not_configured', 'Broker renewal API is not available.');
    return broker.requestRenewal(clientId, { by: actor, rotateKey });
  }

  async function recoveryTicket(clientId, { actor, ttlHours = null }) {
    if (typeof broker.recoveryTicket !== 'function') throw new ProvisioningError(503, 'broker_not_configured', 'Broker renewal API is not available.');
    const active = await store.latestActive(clientId);
    if (active && active.revoke_requested_at) throw new ProvisioningError(409, 'revoking', clientId + ' is being revoked.');
    return broker.recoveryTicket(clientId, { by: actor, ttlHours });
  }

  return { register, renew, rotate, revoke, updateAcl, status, claimHandover, confirmHandover, describeAccount, reconcile, drive, present, certificates, requestRenewal, recoveryTicket, importRenewals };
}

module.exports = { createProvisioningService, ProvisioningError, KINDS, KEY_MODES, BROKER_SOURCE, DEFAULTS };
