'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const brokerFiles = require('./brokerFiles.js');
const { mesh } = require('./shared.js');

const { ServiceError } = mesh;

/**
 * Identity guard: detection of cloned MQTT identities and the controlled
 * life cycle of a compromised identity. Runs in the broker process (it sees the
 * live sessions); its decisions are persisted so the Registry API, Aedes or
 * Mosquitto running elsewhere read the same status (mqtt_identity_state.json).
 *
 * THREAT: firmware, private key, certificate, HMAC key, topics and clientId are
 * copied to another device. Every credential check (mTLS, HMAC, ACL, and the
 * challenge-response of identityChallenge.js) then succeeds for BOTH devices:
 * they hold the same secrets, so no cryptographic check can tell them apart.
 * What remains observable is behaviour: two holders of one identity are alive
 * at the same time, alternate their sessions, or disagree on a monotonic
 * counter. The guard detects those, alerts, and lets an administrator decide.
 *
 * Connect policy (never disconnects the session already connected because a new
 * one arrives with the same clientId):
 *   no live session                         -> allow                       (connected)
 *   live session idle >= staleMs            -> allow, broker replaces it   (stale_takeover: reboot,
 *                                              Wi-Fi roam, half-open TCP)
 *   live session active                     -> REJECT the new session      (duplicate_rejected)
 *   status quarantined / compromised        -> reject                      (blocked)
 *   staleMs = keepalive * staleFactor (MQTT spec 1.5), or defaultStaleSeconds when keepalive is 0.
 *
 * A legitimate reconnect is rejected at most until its own old session times
 * out (<= staleMs), then succeeds. Suspicion is raised only on evidence:
 *   concurrent_sessions  the live session SENT TRAFFIC after a duplicate was rejected
 *                        (a rebooted device cannot), duplicates >= duplicateThreshold
 *   session_flapping     >= flapThreshold sessions in windowSeconds from >= 2 addresses,
 *                        coming back to an earlier address (A, B, A ...)
 *   counter_regression   challenge counter went backwards / repeated (identityChallenge.js)
 * Suspicion creates an alert; quarantine is automatic only with autoQuarantine
 * (default false: a false positive must never lock out a real device unattended).
 *
 * Life cycle (admin, through the Registry API):
 *   active --quarantine--> quarantined --release--> active
 *   active|quarantined --compromise--> compromised   (certificates deny-listed, HMAC key and
 *                                                     entries removed, every session closed)
 *   compromised --approveRecovery (device verified)--> recovering --register new identity--> active
 *   recovering (ttl over) -> compromised
 *
 * Nothing secret is stored or logged here: clientId, short fingerprints
 * (public), remote addresses, reasons.
 */
const STATUSES = Object.freeze({ active: 'active', quarantined: 'quarantined', compromised: 'compromised', recovering: 'recovering' });
const BLOCKING = [STATUSES.quarantined, STATUSES.compromised];
const SEVERITY = { info: 'info', warning: 'warning', critical: 'critical' };
const CONFIG_FILE = 'mqtt_identity_guard.json';
const DATA_FILE = 'identity-guard.json';
const CLIENT_ID = /^[A-Za-z0-9_.-]{1,64}$/;
const VERIFICATION_METHODS = ['physical_inspection', 'serial_match', 'owner_confirmation', 'factory_reflash', 'other'];

const DEFAULTS = Object.freeze({
  staleFactor: 1.5,
  defaultStaleSeconds: 90,
  windowSeconds: 600,
  duplicateThreshold: 3,
  flapThreshold: 4,
  autoQuarantine: false,
  historyPerClient: 200,
  maxAlerts: 1000,
  recoveryTtlHours: 72,
  challenge: { mode: 'off', clients: [], timeoutSeconds: 20, intervalSeconds: 0, topicPrefix: '_identity', maxCounterSkip: 1000000 },
});

function bad(message) { return new ServiceError(400, 'invalid_input', message); }
function assertClientId(clientId) {
  if (typeof clientId !== 'string' || !CLIENT_ID.test(clientId)) throw bad('clientId must be 1-64 letters, digits, dots, underscores or hyphens.');
}
function text(value, max = 200) { return value == null ? null : String(value).replace(/[\r\n\t]/g, ' ').slice(0, max); }
const shortFp = (f) => (typeof f === 'string' && f ? f.toUpperCase().slice(0, 23) : null); // first 8 bytes
const addressOf = (remote) => (typeof remote === 'string' ? remote.replace(/^::ffff:/, '') : null);
// Host part for comparisons ("10.0.0.5:1234" -> "10.0.0.5", "[fe80::1]:1234" -> "fe80::1").
function hostOf(address) {
  if (!address) return null;
  const v6 = /^\[([^\]]+)\](?::\d+)?$/.exec(address);
  if (v6) return v6[1];
  return (address.match(/:/g) || []).length === 1 ? address.replace(/:\d+$/, '') : address;
}

function num(v, d, min, max) {
  const n = Number(v);
  return Number.isFinite(n) && n >= min && n <= max ? n : d;
}

function normaliseConfig(raw) {
  const v = raw && typeof raw === 'object' ? raw : {};
  const c = v.challenge && typeof v.challenge === 'object' ? v.challenge : {};
  const prefix = typeof c.topicPrefix === 'string' && /^[A-Za-z0-9_$-]{1,32}$/.test(c.topicPrefix) ? c.topicPrefix : DEFAULTS.challenge.topicPrefix;
  return {
    staleFactor: num(v.staleFactor, DEFAULTS.staleFactor, 1, 10),
    defaultStaleSeconds: num(v.defaultStaleSeconds, DEFAULTS.defaultStaleSeconds, 5, 86400),
    windowSeconds: num(v.windowSeconds, DEFAULTS.windowSeconds, 30, 86400),
    duplicateThreshold: num(v.duplicateThreshold, DEFAULTS.duplicateThreshold, 1, 1000),
    flapThreshold: num(v.flapThreshold, DEFAULTS.flapThreshold, 2, 1000),
    autoQuarantine: v.autoQuarantine === true,
    historyPerClient: num(v.historyPerClient, DEFAULTS.historyPerClient, 10, 5000),
    maxAlerts: num(v.maxAlerts, DEFAULTS.maxAlerts, 10, 100000),
    recoveryTtlHours: num(v.recoveryTtlHours, DEFAULTS.recoveryTtlHours, 1, 720),
    challenge: {
      mode: ['off', 'monitor', 'enforce'].includes(c.mode) ? c.mode : DEFAULTS.challenge.mode,
      clients: Array.isArray(c.clients) ? c.clients.filter((x) => typeof x === 'string') : [],
      timeoutSeconds: num(c.timeoutSeconds, DEFAULTS.challenge.timeoutSeconds, 2, 600),
      intervalSeconds: num(c.intervalSeconds, DEFAULTS.challenge.intervalSeconds, 0, 86400),
      topicPrefix: prefix,
      maxCounterSkip: num(c.maxCounterSkip, DEFAULTS.challenge.maxCounterSkip, 1, Number.MAX_SAFE_INTEGER),
    },
  };
}

function createIdentityGuard({ brokerDir, files = brokerFiles, dataDir = null, config = null, now = () => Date.now(), log = console, persistDelayMs = 2000 }) {
  const dataFile = path.join(dataDir || path.join(brokerDir, 'registry-data'), DATA_FILE);
  const configFile = path.join(brokerDir, CONFIG_FILE);
  let configCache = config ? { mtime: Infinity, value: normaliseConfig(config) } : { mtime: -1, value: normaliseConfig(null) };
  let statusCache = { mtime: -1, value: null };
  let registry = null;
  let sessionsAdapter = { list: () => [], disconnect: () => 0 };
  const listeners = [];

  // live sessions seen by this broker: clientId -> session
  const live = new Map();
  // persisted: per-client history, alerts, challenge counters
  const data = { history: {}, alerts: [], counters: {}, seq: 0 };
  load();

  // ---- configuration / persisted state -------------------------------------
  function cfg() {
    if (config) return configCache.value;
    try {
      const st = fs.statSync(configFile);
      if (st.mtimeMs !== configCache.mtime) {
        configCache = { mtime: st.mtimeMs, value: normaliseConfig(JSON.parse(fs.readFileSync(configFile, 'utf8'))) };
      }
    } catch (e) {
      if (e.code !== 'ENOENT') log.warn && log.warn('[identity] ' + CONFIG_FILE + ' not loaded (' + e.message + '); using the previous settings');
      else if (configCache.mtime !== 0) configCache = { mtime: 0, value: normaliseConfig(null) };
    }
    return configCache.value;
  }

  function load() {
    try {
      const v = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
      if (v && typeof v === 'object') {
        data.history = v.history && typeof v.history === 'object' ? v.history : {};
        data.alerts = Array.isArray(v.alerts) ? v.alerts : [];
        data.counters = v.counters && typeof v.counters === 'object' ? v.counters : {};
        data.seq = Number(v.seq) || 0;
      }
    } catch (e) {
      if (e.code !== 'ENOENT') log.warn && log.warn('[identity] history not loaded: ' + e.message);
    }
  }

  let persistTimer = null;
  function persistSoon() {
    if (persistTimer) return;
    persistTimer = setTimeout(() => { persistTimer = null; flush(); }, persistDelayMs);
    if (persistTimer.unref) persistTimer.unref();
  }
  function flush() {
    if (persistTimer) { clearTimeout(persistTimer); persistTimer = null; }
    try {
      fs.mkdirSync(path.dirname(dataFile), { recursive: true });
      const tmp = dataFile + '.' + process.pid + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(data), { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, dataFile);
    } catch (e) {
      log.error && log.error('[identity] history not saved: ' + e.message);
    }
  }

  /** Status entries, re-read when another process changed the file. Throws when unreadable (fail closed). */
  function statuses() {
    const file = path.join(brokerDir, files.FILES.identity.name);
    let mtime = 0;
    try { mtime = fs.statSync(file).mtimeMs; } catch (e) { if (e.code !== 'ENOENT') throw e; }
    if (mtime !== statusCache.mtime || !statusCache.value) {
      statusCache = { mtime, value: files.readBrokerFiles(brokerDir, ['identity']).identity.clients };
    }
    return statusCache.value;
  }

  function statusOf(clientId) {
    const entry = statuses()[clientId];
    if (!entry) return { status: STATUSES.active };
    if (entry.status === STATUSES.recovering && entry.recovery && Date.parse(entry.recovery.expiresAt) <= now()) {
      return Object.assign({}, entry, { status: STATUSES.compromised, recoveryExpired: true });
    }
    return entry;
  }

  function writeStatus(clientId, mutate) {
    let out = null;
    files.updateBrokerFiles(brokerDir, ['identity'], (s) => {
      const current = s.identity.clients[clientId] || { status: STATUSES.active, changes: [] };
      out = mutate(current) || current;
      out.changes = (out.changes || []).slice(-19);
      s.identity.clients[clientId] = out;
    });
    statusCache.mtime = -1;
    return out;
  }

  // ---- events / alerts -----------------------------------------------------
  function record(clientId, type, severity, fields = {}) {
    const event = Object.assign({ id: ++data.seq, at: new Date(now()).toISOString(), clientId, type, severity }, fields);
    const list = data.history[clientId] || (data.history[clientId] = []);
    list.push(event);
    const max = cfg().historyPerClient;
    if (list.length > max) list.splice(0, list.length - max);
    persistSoon();
    const line = '[identity] ' + type + ' ' + clientId + (fields.remote ? ' from ' + fields.remote : '') + (fields.detail ? ' (' + fields.detail + ')' : '');
    if (severity === SEVERITY.critical) log.error && log.error(line);
    else if (severity === SEVERITY.warning) log.warn && log.warn(line);
    else log.info && log.info(line);
    return event;
  }

  function recent(clientId, types, sinceMs) {
    return (data.history[clientId] || []).filter((e) => types.includes(e.type) && Date.parse(e.at) >= sinceMs);
  }

  function raiseAlert(clientId, reason, severity, evidence) {
    let alert = data.alerts.find((a) => a.clientId === clientId && a.reason === reason && a.status === 'open');
    const at = new Date(now()).toISOString();
    if (alert) {
      alert.lastAt = at;
      alert.count += 1;
      alert.evidence = mergeEvidence(alert.evidence, evidence);
    } else {
      alert = { id: 'al_' + crypto.randomBytes(6).toString('hex'), clientId, reason, severity, status: 'open', firstAt: at, lastAt: at, count: 1, evidence: mergeEvidence({}, evidence) };
      data.alerts.push(alert);
      const max = cfg().maxAlerts;
      if (data.alerts.length > max) {
        const drop = data.alerts.findIndex((a) => a.status !== 'open');
        data.alerts.splice(drop === -1 ? 0 : drop, 1);
      }
      record(clientId, 'suspected_clone', severity, { detail: reason, alertId: alert.id, addresses: alert.evidence.addresses });
      listeners.forEach((fn) => { try { fn(Object.assign({}, alert)); } catch (e) { log.warn && log.warn('[identity] alert listener: ' + e.message); } });
      if (cfg().autoQuarantine && severity === SEVERITY.critical && statusOf(clientId).status === STATUSES.active) {
        quarantine(clientId, { by: 'identity-guard', reason: 'auto: ' + reason });
      }
    }
    persistSoon();
    return alert;
  }

  function mergeEvidence(prev, next) {
    const uniq = (a, b) => Array.from(new Set([].concat(a || [], b || []).filter(Boolean))).slice(-10);
    return { addresses: uniq(prev.addresses, next.addresses), fingerprints: uniq(prev.fingerprints, next.fingerprints), note: next.note || prev.note || null };
  }

  function evaluate(clientId) {
    const c = cfg();
    const since = now() - c.windowSeconds * 1000;
    const dups = recent(clientId, ['duplicate_rejected'], since);
    if (dups.length >= c.duplicateThreshold) {
      // Proof of two live holders: the connected session was active AFTER a duplicate was rejected.
      const first = Date.parse(dups[0].at);
      const proof = dups.find((e) => e.existingSessionId === dups[0].existingSessionId && e.existingLastActivityAt && Date.parse(e.existingLastActivityAt) > first);
      if (proof) {
        raiseAlert(clientId, 'concurrent_sessions', SEVERITY.critical, {
          addresses: dups.map((e) => e.existingRemote).concat(dups.map((e) => e.remote)),
          fingerprints: dups.map((e) => e.fingerprint),
          note: dups.length + ' duplicate connection(s) rejected while the connected session stayed active',
        });
      }
    }
    const connects = recent(clientId, ['connected'], since);
    if (connects.length >= c.flapThreshold) {
      const addrs = connects.map((e) => hostOf(e.remote));
      let returns = 0;
      for (let i = 2; i < addrs.length; i++) {
        if (addrs[i] !== addrs[i - 1] && addrs.slice(0, i - 1).includes(addrs[i])) returns++;
      }
      if (new Set(addrs).size >= 2 && returns >= 1) {
        raiseAlert(clientId, 'session_flapping', SEVERITY.warning, {
          addresses: addrs, fingerprints: connects.map((e) => e.fingerprint),
          note: connects.length + ' sessions in ' + c.windowSeconds + ' s alternating between ' + new Set(addrs).size + ' addresses',
        });
      }
    }
  }

  function staleMsOf(session) {
    const c = cfg();
    return session.keepalive > 0 ? session.keepalive * 1000 * c.staleFactor : c.defaultStaleSeconds * 1000;
  }

  // ---- broker hooks --------------------------------------------------------
  /**
   * Called after the credentials of a connection were verified, before the
   * broker registers it. Returns { allow, reason }. A rejection here is not an
   * authentication failure (brute-force counters must not grow).
   */
  function checkConnect({ clientId, remote = null, fingerprint256 = null }) {
    const addr = addressOf(remote);
    const fp = shortFp(fingerprint256);
    let st;
    try { st = statusOf(clientId); } catch (e) {
      log.error && log.error('[identity] ' + files.FILES.identity.name + ' unreadable, connection refused: ' + e.message);
      return { allow: false, reason: 'identity_state_unavailable' };
    }
    if (BLOCKING.includes(st.status)) {
      record(clientId, 'blocked', SEVERITY.warning, { remote: addr, fingerprint: fp, detail: 'identity ' + st.status });
      return { allow: false, reason: 'identity_' + st.status };
    }
    const session = live.get(clientId);
    if (!session) return { allow: true, reason: 'new_session' };
    const idle = now() - session.lastActivityAt;
    if (idle >= staleMsOf(session)) {
      record(clientId, 'stale_takeover', SEVERITY.info, { remote: addr, fingerprint: fp, existingRemote: session.remote, existingSessionId: session.sessionId, detail: 'previous session idle ' + Math.round(idle / 1000) + ' s' });
      return { allow: true, reason: 'stale_takeover' };
    }
    record(clientId, 'duplicate_rejected', SEVERITY.warning, {
      remote: addr, fingerprint: fp, existingRemote: session.remote, existingSessionId: session.sessionId,
      existingLastActivityAt: new Date(session.lastActivityAt).toISOString(),
      detail: 'connected session active ' + Math.round(idle / 1000) + ' s ago',
    });
    evaluate(clientId);
    return { allow: false, reason: 'duplicate_session' };
  }

  function sessionOpened({ clientId, sessionId, keepalive = 0, remote = null, fingerprint256 = null }) {
    const addr = addressOf(remote);
    const last = (data.history[clientId] || []).slice().reverse().find((e) => e.type === 'disconnected');
    const gap = last ? Math.round((now() - Date.parse(last.at)) / 1000) : null;
    live.set(clientId, { clientId, sessionId, keepalive: Number(keepalive) || 0, remote: addr, fingerprint: shortFp(fingerprint256), connectedAt: now(), lastActivityAt: now() });
    record(clientId, 'connected', SEVERITY.info, { remote: addr, fingerprint: shortFp(fingerprint256), sessionId, detail: gap == null ? null : 'reconnect after ' + gap + ' s' });
    evaluate(clientId);
  }

  function activity(clientId, sessionId) {
    const s = live.get(clientId);
    if (s && s.sessionId === sessionId) s.lastActivityAt = now();
  }

  function sessionClosed(clientId, sessionId, reason = null) {
    const s = live.get(clientId);
    if (!s || s.sessionId !== sessionId) return;
    live.delete(clientId);
    record(clientId, 'disconnected', SEVERITY.info, { remote: s.remote, sessionId, detail: text(reason, 64) });
  }

  function liveSession(clientId) {
    const s = live.get(clientId);
    return s ? Object.assign({}, s, { connectedAt: new Date(s.connectedAt).toISOString(), lastActivityAt: new Date(s.lastActivityAt).toISOString() }) : null;
  }

  /** Monotonic challenge counter (identityChallenge.js). Returns false on regression. */
  function recordCounter(clientId, counter, { sessionId, remote } = {}) {
    const prev = data.counters[clientId];
    const c = cfg();
    data.counters[clientId] = Math.max(Number(prev) || 0, counter);
    persistSoon();
    if (prev != null && counter <= prev) {
      record(clientId, 'counter_regression', SEVERITY.critical, { sessionId, remote: addressOf(remote), detail: 'counter ' + counter + ' after ' + prev });
      raiseAlert(clientId, 'counter_regression', SEVERITY.critical, { addresses: [addressOf(remote)], note: 'challenge counter went from ' + prev + ' to ' + counter + ' (clone, or device storage reset)' });
      return false;
    }
    if (prev != null && counter - prev > c.challenge.maxCounterSkip) {
      record(clientId, 'counter_jump', SEVERITY.warning, { sessionId, detail: 'counter ' + counter + ' after ' + prev });
    }
    return true;
  }

  // ---- admin operations ----------------------------------------------------
  function bindRegistry(reg) { registry = reg; }
  function bindSessions(adapter) { if (adapter) sessionsAdapter = adapter; }
  function onAlert(fn) { listeners.push(fn); }

  function disconnectAll(clientId, reason) {
    let n = 0;
    for (const s of sessionsAdapter.list()) if (s.clientId === clientId) n += sessionsAdapter.disconnect(clientId, reason);
    if (!n && live.has(clientId)) n += sessionsAdapter.disconnect(clientId, reason);
    const s = live.get(clientId);
    if (s) sessionClosed(clientId, s.sessionId, reason);
    return n;
  }

  function change(entry, status, by, reason) {
    const at = new Date(now()).toISOString();
    (entry.changes = entry.changes || []).push({ from: entry.status || STATUSES.active, to: status, by, reason, at });
    Object.assign(entry, { status, since: at, by, reason });
    return entry;
  }

  function actorOf(by) {
    const v = text(by, 96);
    if (!v) throw bad('by (the administrator) is required.');
    return v;
  }

  /** Isolation while investigating: every session closed, connections and renewals refused. */
  function quarantine(clientId, { by, reason = null } = {}) {
    assertClientId(clientId);
    const actor = actorOf(by);
    const why = text(reason, 200) || 'suspected clone';
    const cur = statusOf(clientId);
    if (cur.status === STATUSES.compromised) throw new ServiceError(409, 'identity_compromised', clientId + ' is already marked compromised.');
    const entry = writeStatus(clientId, (e) => change(e, STATUSES.quarantined, actor, why));
    const disconnected = disconnectAll(clientId, 'identity_quarantined');
    record(clientId, 'quarantined', SEVERITY.warning, { by: actor, detail: why });
    return { clientId, status: entry.status, disconnected };
  }

  function release(clientId, { by, note = null } = {}) {
    assertClientId(clientId);
    const actor = actorOf(by);
    if (statusOf(clientId).status !== STATUSES.quarantined) throw new ServiceError(409, 'not_quarantined', clientId + ' is not quarantined.');
    const entry = writeStatus(clientId, (e) => change(e, STATUSES.active, actor, text(note, 200) || 'released'));
    record(clientId, 'released', SEVERITY.info, { by: actor, detail: text(note, 200) });
    resolveAlerts(clientId, actor, 'released: ' + (text(note, 120) || 'false positive'));
    return { clientId, status: entry.status };
  }

  /**
   * Confirmed compromise: status first (new connections refused even if a later
   * step fails), then the registry revokes the certificates (deny-list), the
   * HMAC key, ACL and legacy password, and every live session is closed.
   */
  function markCompromised(clientId, { by, reason = null } = {}) {
    assertClientId(clientId);
    const actor = actorOf(by);
    const why = text(reason, 200) || 'key_compromise';
    const before = registry ? registry.getClient(clientId) : null;
    const fingerprints = before ? [before.fingerprint256, before.previousFingerprint256].filter(Boolean) : [];
    writeStatus(clientId, (e) => {
      change(e, STATUSES.compromised, actor, why);
      e.compromisedFingerprints = Array.from(new Set([].concat(e.compromisedFingerprints || [], fingerprints))).slice(-20);
      delete e.recovery;
      return e;
    });
    let revoke = null;
    if (registry && before && before.exists) revoke = registry.revokeClient(clientId, { reason: 'key_compromise', removeAcl: false });
    const disconnected = (revoke ? revoke.disconnected : 0) + disconnectAll(clientId, 'identity_compromised');
    delete data.counters[clientId];
    record(clientId, 'compromised', SEVERITY.critical, { by: actor, detail: why });
    persistSoon();
    return { clientId, status: STATUSES.compromised, revokedFingerprints: revoke ? revoke.revokedFingerprints : [], revokeConfirmed: revoke ? revoke.confirmed : true, disconnected };
  }

  /**
   * The real device was verified out of band (physical inspection, serial, owner):
   * ONE new identity may be registered for clientId within ttlHours. The old
   * certificates stay deny-listed; the new one must use a new key.
   */
  function approveRecovery(clientId, { by, method, reference = null, note = null, ttlHours = null } = {}) {
    assertClientId(clientId);
    const actor = actorOf(by);
    if (!VERIFICATION_METHODS.includes(method)) throw bad('method must be one of ' + VERIFICATION_METHODS.join(', ') + '.');
    const cur = statusOf(clientId);
    if (cur.status !== STATUSES.compromised) throw new ServiceError(409, 'not_compromised', 'Recovery starts from a compromised identity (' + clientId + ' is ' + cur.status + ').');
    const hours = ttlHours == null ? cfg().recoveryTtlHours : Number(ttlHours);
    if (!Number.isInteger(hours) || hours < 1 || hours > 720) throw bad('ttlHours must be 1-720.');
    const expiresAt = new Date(now() + hours * 3600000).toISOString();
    const entry = writeStatus(clientId, (e) => {
      change(e, STATUSES.recovering, actor, 'device verified: ' + method);
      e.recovery = { approvedBy: actor, approvedAt: new Date(now()).toISOString(), expiresAt, method, reference: text(reference, 120), note: text(note, 300) };
      return e;
    });
    record(clientId, 'recovery_approved', SEVERITY.info, { by: actor, detail: method + (reference ? ' ' + text(reference, 60) : '') + ', until ' + expiresAt });
    return { clientId, status: entry.status, recovery: entry.recovery };
  }

  /** registry.registerClient guard. existingFingerprint: the fingerprint currently registered (null if none). */
  function assertRegistrable(clientId, fingerprint256, existingFingerprint) {
    const st = statusOf(clientId);
    const fp = String(fingerprint256 || '').toUpperCase();
    if (st.status === STATUSES.compromised) {
      throw new ServiceError(409, 'identity_compromised', clientId + ' is compromised' + (st.recoveryExpired ? ' (recovery window expired)' : '') + ': an administrator must verify the device and approve recovery first.');
    }
    if ((st.compromisedFingerprints || []).map((f) => String(f).toUpperCase()).includes(fp)) {
      throw new ServiceError(409, 'certificate_compromised', 'This certificate belongs to a compromised identity.');
    }
    if (st.status === STATUSES.quarantined && String(existingFingerprint || '').toUpperCase() !== fp) {
      throw new ServiceError(409, 'identity_quarantined', clientId + ' is quarantined; release it or mark it compromised first.');
    }
  }

  function onRegistered(clientId, fingerprint256) {
    const st = statusOf(clientId);
    if (st.status !== STATUSES.recovering) return;
    writeStatus(clientId, (e) => {
      change(e, STATUSES.active, e.recovery ? e.recovery.approvedBy : 'registry', 'new identity issued');
      e.generation = (Number(e.generation) || 0) + 1;
      e.reissuedAt = new Date(now()).toISOString();
      e.currentFingerprint256 = String(fingerprint256).toUpperCase();
      return e;
    });
    record(clientId, 'identity_reissued', SEVERITY.info, { fingerprint: shortFp(fingerprint256), detail: 'new identity registered after recovery' });
    resolveAlerts(clientId, 'registry', 'identity reissued');
  }

  function isBlocked(clientId) {
    try { return BLOCKING.includes(statusOf(clientId).status); } catch (e) { return true; }
  }

  function resolveAlerts(clientId, by, note) {
    const at = new Date(now()).toISOString();
    data.alerts.filter((a) => a.clientId === clientId && a.status !== 'resolved').forEach((a) => Object.assign(a, { status: 'resolved', resolvedBy: by, resolvedAt: at, note: text(note, 200) }));
    persistSoon();
  }

  function acknowledgeAlert(alertId, { by, note = null } = {}) {
    const actor = actorOf(by);
    const alert = data.alerts.find((a) => a.id === alertId);
    if (!alert) throw new ServiceError(404, 'not_found', 'Unknown alert.');
    Object.assign(alert, { status: 'acknowledged', ackBy: actor, ackAt: new Date(now()).toISOString(), note: text(note, 200) });
    record(alert.clientId, 'alert_acknowledged', SEVERITY.info, { by: actor, alertId, detail: text(note, 120) });
    return Object.assign({}, alert);
  }

  // ---- read side -----------------------------------------------------------
  function alerts({ status = 'open', clientId = null } = {}) {
    return data.alerts
      .filter((a) => (status === 'all' || a.status === status) && (!clientId || a.clientId === clientId))
      .slice().sort((a, b) => (a.lastAt < b.lastAt ? 1 : -1));
  }

  function history(clientId, { limit = 100 } = {}) {
    assertClientId(clientId);
    const n = Math.max(1, Math.min(Number(limit) || 100, 1000));
    return (data.history[clientId] || []).slice(-n).reverse();
  }

  // Public registration data (no key): fingerprints, ACL topics, label.
  function registrationOf(clientId) {
    if (!registry) return null;
    try {
      const r = registry.getClient(clientId);
      return { exists: r.exists, fingerprint256: r.fingerprint256, previousFingerprint256: r.previousFingerprint256, label: r.label, kind: r.kind, notAfter: r.notAfter, acl: r.acl ? { publish: r.acl.publish, subscribe: r.acl.subscribe } : null, revokedFingerprints: r.revokedFingerprints };
    } catch (e) {
      return null;
    }
  }

  function describe(clientId) {
    assertClientId(clientId);
    const st = statusOf(clientId);
    return {
      clientId,
      status: st.status,
      since: st.since || null,
      by: st.by || null,
      reason: st.reason || null,
      recovery: st.recovery || null,
      recoveryExpired: Boolean(st.recoveryExpired),
      generation: st.generation || null,
      changes: st.changes || [],
      session: liveSession(clientId),
      registration: registrationOf(clientId),
      alerts: alerts({ status: 'all', clientId }).slice(0, 20),
      history: history(clientId, { limit: 100 }),
    };
  }

  function overview() {
    const states = statuses();
    const ids = new Set([].concat(Object.keys(states), Object.keys(data.history), Array.from(live.keys())));
    const since = now() - 24 * 3600000;
    const clients = Array.from(ids).filter((id) => CLIENT_ID.test(id)).map((id) => {
      const st = statusOf(id);
      const h = data.history[id] || [];
      const last = h[h.length - 1] || null;
      const count = (type) => h.filter((e) => e.type === type && Date.parse(e.at) >= since).length;
      return {
        clientId: id,
        status: st.status,
        since: st.since || null,
        online: live.has(id),
        session: liveSession(id),
        lastEvent: last ? { type: last.type, at: last.at, remote: last.remote || null } : null,
        last24h: { connected: count('connected'), duplicates: count('duplicate_rejected'), takeovers: count('stale_takeover'), blocked: count('blocked'), challengeFailures: count('challenge_failed') + count('challenge_timeout') + count('challenge_replay') },
        openAlerts: data.alerts.filter((a) => a.clientId === id && a.status === 'open').length,
      };
    });
    return { clients, alerts: alerts({ status: 'open' }), config: publicConfig() };
  }

  function publicConfig() {
    const c = cfg();
    return { staleFactor: c.staleFactor, defaultStaleSeconds: c.defaultStaleSeconds, windowSeconds: c.windowSeconds, duplicateThreshold: c.duplicateThreshold, flapThreshold: c.flapThreshold, autoQuarantine: c.autoQuarantine, challengeMode: c.challenge.mode };
  }

  return {
    config: cfg, checkConnect, sessionOpened, sessionClosed, activity, liveSession, recordCounter, record,
    bindRegistry, bindSessions, onAlert, quarantine, release, markCompromised, approveRecovery,
    assertRegistrable, onRegistered, isBlocked, statusOf, acknowledgeAlert, alerts, history, describe, overview, flush,
  };
}

module.exports = { createIdentityGuard, normaliseIdentityConfig: normaliseConfig, IDENTITY_STATUSES: STATUSES, VERIFICATION_METHODS };
