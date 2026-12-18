'use strict';
const crypto = require('crypto');
const brokerFiles = require('./brokerFiles.js');
const { evaluatePeer, revokedSet } = require('./certPolicy.js');

/**
 * Broker client registry: the only writer of the broker JSON files, running on
 * the broker host. Remote services reach it through registry/api.js.
 *
 *   registerClient  certificate fingerprint (+ ACL, label, optional legacy
 *                   username/password and HMAC key) for one clientId; returns a
 *                   confirmation read back from disk
 *   updateAcl       replace / merge the clientId's ACL rule
 *   revokeClient    deny-list the certificate(s), remove the entries and
 *                   disconnect the live sessions
 *   getClient / listClients   state for reconciliation
 *   sweepSessions   disconnects sessions that no longer pass certPolicy
 *
 * sessions adapter (MqttBroker1885.js): { list() -> [{clientId, fingerprint256}],
 * disconnect(clientId, reason) -> number of sessions closed }.
 */
const { mesh } = require('./shared.js');

const { ServiceError } = mesh;

const CLIENT_ID = /^[A-Za-z0-9_.-]{1,64}$/;
const FINGERPRINT = /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/;
const PROVISIONING_SOURCE = 'provisioning';
const MAX_TOPICS = 64;
// Rotation grace period: renewal policy graceDays (renewalPolicy.js) is at most 30.
const MAX_GRACE_SECONDS = 30 * 24 * 3600;
const KINDS = ['device', 'service', 'account'];

const nullSessions = { list: () => [], disconnect: () => 0 };

function bad(message) { return new ServiceError(400, 'invalid_input', message); }

function assertClientId(clientId) {
  if (typeof clientId !== 'string' || !CLIENT_ID.test(clientId)) throw bad('clientId must be 1-64 letters, digits, dots, underscores or hyphens.');
}

function normFingerprint(value, field = 'fingerprint256') {
  const v = typeof value === 'string' ? value.toUpperCase() : '';
  if (!FINGERPRINT.test(v)) throw bad(field + ' must be a SHA-256 fingerprint (AA:BB:...).');
  return v;
}

// MQTT topic filter: no NUL, '#' only as the last level, '+' only as a whole level.
function validTopicFilter(topic) {
  if (typeof topic !== 'string' || !topic || topic.length > 256 || topic.includes('\u0000')) return false;
  const levels = topic.split('/');
  return levels.every((level, i) =>
    (level === '#' ? i === levels.length - 1 : true) &&
    (level.includes('#') ? level === '#' : true) &&
    (level.includes('+') ? level === '+' : true));
}

function normaliseAcl(acl) {
  if (!acl || typeof acl !== 'object') throw bad('acl must be {publish: [...], subscribe: [...]}.');
  const out = {};
  for (const action of ['publish', 'subscribe']) {
    const list = acl[action] == null ? [] : acl[action];
    if (!Array.isArray(list) || list.length > MAX_TOPICS) throw bad('acl.' + action + ' must be an array of at most ' + MAX_TOPICS + ' topic filters.');
    const bad1 = list.find((t) => !validTopicFilter(t));
    if (bad1 !== undefined) throw bad('acl.' + action + ' has an invalid topic filter: ' + JSON.stringify(bad1));
    out[action] = Array.from(new Set(list));
  }
  return out;
}

function effectiveRule(rules, clientId) {
  let rule = null;
  rules.forEach((r) => { if (r && (r.clientId === clientId || r.username === clientId)) rule = r; });
  return rule;
}

function configVersion(parts) {
  return crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 16);
}

/**
 * identity (optional, registry/identityGuard.js): quarantined / compromised
 * identities cannot register a new certificate, renew (evaluateClient) or keep
 * a session (sweepSessions); a registration during an approved recovery
 * re-activates the identity.
 */
function createRegistry({ brokerDir, sessions = nullSessions, files = brokerFiles, now = () => Date.now(), log = console, identity = null }) {
  function read(keys) {
    return files.readBrokerFiles(brokerDir, keys);
  }

  function snapshot(clientId) {
    const s = read(['deviceCerts', 'clientIds', 'acl', 'revoked']);
    const cert = s.deviceCerts.devices.find((d) => d && d.clientId === clientId) || null;
    const client = s.clientIds.clients.find((c) => c && c.clientId === clientId) || null;
    const rule = effectiveRule(s.acl.rules, clientId);
    const revoked = s.revoked.certificates.filter((c) => c.clientId === clientId).map((c) => c.fingerprint256);
    const acl = rule ? { publish: rule.publish || [], subscribe: rule.subscribe || [], source: rule.source || null } : null;
    return {
      clientId,
      exists: Boolean(cert),
      fingerprint256: cert ? cert.fingerprint256 || null : null,
      previousFingerprint256: cert ? cert.previousFingerprint256 || null : null,
      previousValidUntil: cert ? cert.previousValidUntil || null : null,
      source: cert ? cert.source || null : null,
      generation: cert ? cert.generation || null : null,
      kind: cert ? cert.kind || null : null,
      notAfter: cert ? cert.notAfter || null : null,
      label: client ? client.label || null : null,
      acl,
      revokedFingerprints: revoked,
      configVersion: configVersion([cert, client, rule]),
    };
  }

  /**
   * input: { clientId, fingerprint256, acl?, label?, username?, password?, messageAuthKey?,
   *          source?, generation?, replaceFingerprint256?, graceSeconds?, force?,
   *          kind?, notAfter?, legacyPreviousFingerprint256? }
   * A different registered fingerprint is replaced only when replaceFingerprint256
   * names it (optimistic concurrency) or force is set (reconciliation).
   * legacyPreviousFingerprint256: an entry written before fingerprints were
   * mandatory (subjectCN only) gets this fingerprint as its grace-period
   * predecessor, so a legacy device keeps working until it switches.
   */
  function registerClient(input) {
    const clientId = input.clientId;
    assertClientId(clientId);
    const fingerprint256 = normFingerprint(input.fingerprint256);
    const acl = input.acl == null ? null : normaliseAcl(input.acl);
    const source = typeof input.source === 'string' && input.source ? input.source.slice(0, 64) : PROVISIONING_SOURCE;
    const grace = input.graceSeconds == null ? 0 : Number(input.graceSeconds);
    if (!Number.isInteger(grace) || grace < 0 || grace > MAX_GRACE_SECONDS) throw bad('graceSeconds must be 0-' + MAX_GRACE_SECONDS + '.');
    if (input.kind != null && !KINDS.includes(input.kind)) throw bad('kind must be one of ' + KINDS.join(', ') + '.');
    const notAfter = input.notAfter == null ? null : new Date(input.notAfter);
    if (notAfter && !Number.isFinite(notAfter.getTime())) throw bad('notAfter must be an ISO date.');
    const legacyPrevious = input.legacyPreviousFingerprint256 ? normFingerprint(input.legacyPreviousFingerprint256, 'legacyPreviousFingerprint256') : null;
    for (const f of ['label', 'username', 'password', 'messageAuthKey']) {
      if (input[f] != null && (typeof input[f] !== 'string' || input[f].length > 128)) throw bad(f + ' must be a string of at most 128 characters.');
    }
    let replaced = null;
    const keys = ['deviceCerts', 'clientIds', 'revoked'];
    if (acl) keys.push('acl');
    if (input.username) keys.push('users');
    if (input.messageAuthKey) keys.push('messageAuth');
    files.updateBrokerFiles(brokerDir, keys, (s) => {
      if (revokedSet(s.revoked).has(fingerprint256)) throw new ServiceError(409, 'certificate_revoked', 'This certificate was revoked and cannot be registered again.');
      const existing = s.deviceCerts.devices.find((d) => d && d.clientId === clientId);
      if (identity) identity.assertRegistrable(clientId, fingerprint256, existing && existing.fingerprint256);
      const entry = { clientId, fingerprint256, source, generation: input.generation == null ? null : input.generation, updatedAt: new Date(now()).toISOString() };
      const kind = input.kind || (existing && existing.kind) || null;
      if (kind) entry.kind = kind;
      if (notAfter) entry.notAfter = notAfter.toISOString();
      else if (existing && existing.fingerprint256 && existing.fingerprint256.toUpperCase() === fingerprint256 && existing.notAfter) entry.notAfter = existing.notAfter;
      if (existing && existing.fingerprint256 && existing.fingerprint256.toUpperCase() !== fingerprint256) {
        const expected = input.replaceFingerprint256 ? normFingerprint(input.replaceFingerprint256, 'replaceFingerprint256') : null;
        if (!input.force && expected !== existing.fingerprint256.toUpperCase()) {
          throw new ServiceError(409, 'fingerprint_conflict', 'clientId ' + clientId + ' is registered with another certificate; pass replaceFingerprint256 to rotate.');
        }
        replaced = existing.fingerprint256.toUpperCase();
        if (grace > 0) {
          entry.previousFingerprint256 = replaced;
          entry.previousValidUntil = new Date(now() + grace * 1000).toISOString();
        }
      } else if (existing && existing.previousFingerprint256) {
        // Same certificate registered again (retry): keep the running grace period.
        entry.previousFingerprint256 = existing.previousFingerprint256;
        entry.previousValidUntil = existing.previousValidUntil;
      } else if (existing && !existing.fingerprint256 && legacyPrevious && legacyPrevious !== fingerprint256 && grace > 0) {
        replaced = legacyPrevious;
        entry.previousFingerprint256 = legacyPrevious;
        entry.previousValidUntil = new Date(now() + grace * 1000).toISOString();
      }
      brokerFiles.removeEntries(s.deviceCerts.devices, 'clientId', clientId);
      s.deviceCerts.devices.push(entry);
      const clientEntry = { clientId, username: input.username || clientId };
      if (input.label) clientEntry.label = input.label;
      brokerFiles.upsertEntry(s.clientIds.clients, 'clientId', clientId, clientEntry);
      if (acl) {
        brokerFiles.removeEntries(s.acl.rules, 'clientId', clientId);
        s.acl.rules.push({ clientId, publish: acl.publish, subscribe: acl.subscribe, source });
      }
      if (input.username) brokerFiles.upsertEntry(s.users.users, 'username', input.username, { username: input.username, password: input.password || '' });
      if (input.messageAuthKey) s.messageAuth.keys[clientId] = input.messageAuthKey;
    });
    let disconnected = 0;
    if (replaced && grace === 0) {
      // The old certificate is no longer accepted: close its sessions now.
      disconnected = sweepSessions().disconnected;
    }
    const state = snapshot(clientId);
    if (state.fingerprint256 !== fingerprint256) {
      throw new ServiceError(500, 'not_confirmed', 'Registration of ' + clientId + ' could not be read back from the broker configuration.');
    }
    if (identity) identity.onRegistered(clientId, fingerprint256);
    log.info && log.info('[registry] registered ' + clientId + ' ' + fingerprint256 + (replaced ? ' (replaced ' + replaced + ', grace ' + grace + ' s)' : ''));
    return Object.assign(state, { confirmed: true, replacedFingerprint256: replaced, disconnected });
  }

  /**
   * mode 'replace': the rule becomes exactly acl (no topic left -> rule removed,
   * the broker denies by default). With ownedSource, a rule of another source for
   * this clientId is never overwritten.
   * mode 'merge': adds topics to the effective rule (creates one marked with source).
   */
  function updateAcl(clientId, { publish = [], subscribe = [], mode = 'replace', source, ownedSource = false, meta = null }) {
    assertClientId(clientId);
    const acl = normaliseAcl({ publish, subscribe });
    if (!['replace', 'merge'].includes(mode)) throw bad('mode must be replace or merge.');
    const ruleSource = typeof source === 'string' && source ? source.slice(0, 64) : PROVISIONING_SOURCE;
    let added = 0;
    files.updateBrokerFiles(brokerDir, ['acl'], (s) => {
      const rules = s.acl.rules;
      if (mode === 'replace') {
        if (ownedSource) {
          const foreign = rules.find((r) => r && (r.clientId === clientId || r.username === clientId) && r.source !== ruleSource);
          if (foreign) throw new ServiceError(409, 'foreign_rule', 'Broker ACL already has a rule for ' + clientId + ' not managed by ' + ruleSource + '.');
        }
        brokerFiles.removeEntries(rules, 'clientId', clientId);
        if (acl.publish.length || acl.subscribe.length) {
          const rule = { clientId, publish: acl.publish, subscribe: acl.subscribe, source: ruleSource, updatedAt: new Date(now()).toISOString() };
          if (meta && typeof meta === 'object') Object.assign(rule, { meta });
          rules.push(rule);
        }
        added = acl.publish.length + acl.subscribe.length;
      } else {
        let rule = effectiveRule(rules, clientId);
        if (!rule) { rule = { clientId, publish: [], subscribe: [], source: ruleSource }; rules.push(rule); }
        for (const action of ['publish', 'subscribe']) {
          if (!Array.isArray(rule[action])) rule[action] = [];
          for (const t of acl[action]) if (!rule[action].includes(t)) { rule[action].push(t); added++; }
        }
      }
    });
    const state = snapshot(clientId);
    return { clientId, acl: state.acl, added, configVersion: state.configVersion, confirmed: true };
  }

  /**
   * Revokes the given fingerprint (default: current + previous of the clientId):
   * deny-list first (new connections refused even if a later step fails), then
   * remove the certificate / ACL / HMAC key entries, then close live sessions.
   */
  function revokeClient(clientId, { fingerprint256 = null, reason = 'unspecified', removeAcl = true } = {}) {
    assertClientId(clientId);
    const explicit = fingerprint256 ? normFingerprint(fingerprint256) : null;
    let targets = [];
    files.updateBrokerFiles(brokerDir, ['deviceCerts', 'revoked'], (s) => {
      const entry = s.deviceCerts.devices.find((d) => d && d.clientId === clientId);
      targets = explicit ? [explicit] : [entry && entry.fingerprint256, entry && entry.previousFingerprint256].filter(Boolean).map((f) => f.toUpperCase());
      const known = revokedSet(s.revoked);
      for (const f of targets) {
        if (!known.has(f)) s.revoked.certificates.push({ clientId, fingerprint256: f, reason: String(reason).slice(0, 64), revokedAt: new Date(now()).toISOString() });
      }
      if (entry) {
        const current = String(entry.fingerprint256 || '').toUpperCase();
        if (!explicit || explicit === current) brokerFiles.removeEntries(s.deviceCerts.devices, 'clientId', clientId);
        else if (String(entry.previousFingerprint256 || '').toUpperCase() === explicit) {
          delete entry.previousFingerprint256;
          delete entry.previousValidUntil;
        }
      }
    });
    const stillRegistered = snapshot(clientId).exists;
    if (!stillRegistered) {
      const keys = ['clientIds', 'messageAuth', 'users'];
      if (removeAcl) keys.push('acl');
      files.updateBrokerFiles(brokerDir, keys, (s) => {
        // The legacy username / password of this client (non-mTLS mode) goes too,
        // unless another client still uses the same username.
        const own = s.clientIds.clients.find((c) => c && c.clientId === clientId);
        const username = own && own.username;
        if (username && !s.clientIds.clients.some((c) => c && c.clientId !== clientId && c.username === username)) {
          brokerFiles.removeEntries(s.users.users, 'username', username);
        }
        brokerFiles.removeEntries(s.clientIds.clients, 'clientId', clientId);
        delete s.messageAuth.keys[clientId];
        if (removeAcl) brokerFiles.removeEntries(s.acl.rules, 'clientId', clientId);
      });
    }
    // Sessions of this clientId using a now-refused certificate, plus any session
    // presenting a revoked fingerprint under another clientId.
    let disconnected = sweepSessions().disconnected;
    if (!stillRegistered) disconnected += sessions.disconnect(clientId, 'revoked');
    log.info && log.info('[registry] revoked ' + clientId + ' ' + targets.join(',') + ' (' + reason + '), ' + disconnected + ' session(s) closed');
    const state = snapshot(clientId);
    return { clientId, revoked: true, revokedFingerprints: targets, disconnected, exists: state.exists, confirmed: targets.every((f) => state.revokedFingerprints.map((x) => x.toUpperCase()).includes(f)) };
  }

  function getClient(clientId) {
    assertClientId(clientId);
    return snapshot(clientId);
  }

  function listClients({ source = null } = {}) {
    const s = read(['deviceCerts']);
    return s.deviceCerts.devices
      .filter((d) => d && d.clientId && (!source || d.source === source))
      .map((d) => ({
        clientId: d.clientId, fingerprint256: d.fingerprint256 || null, source: d.source || null, generation: d.generation || null,
        kind: d.kind || null, notAfter: d.notAfter || null, previousFingerprint256: d.previousFingerprint256 || null, previousValidUntil: d.previousValidUntil || null,
      }));
  }

  /** certPolicy verdict for a peer of clientId, from the files on disk. */
  function evaluateClient(clientId, peer) {
    const s = read(['deviceCerts', 'revoked']);
    const entry = s.deviceCerts.devices.find((d) => d && d.clientId === clientId) || null;
    if (identity && identity.isBlocked(clientId)) return { ok: false, reason: 'identity_blocked', entry };
    return Object.assign(evaluatePeer({ entry, revoked: revokedSet(s.revoked), peer, now: now() }), { entry });
  }

  /**
   * The client connected with its CURRENT certificate: the predecessor kept for
   * the grace period is no longer needed and is dropped now (sessions still
   * using it are closed by the sweep). Returns the retired fingerprint or null.
   */
  function retirePrevious(clientId, currentFingerprint256) {
    const current = normFingerprint(currentFingerprint256);
    let retired = null;
    const s = read(['deviceCerts']);
    const entry = s.deviceCerts.devices.find((d) => d && d.clientId === clientId);
    if (!entry || !entry.previousFingerprint256 || String(entry.fingerprint256 || '').toUpperCase() !== current) return null;
    files.updateBrokerFiles(brokerDir, ['deviceCerts'], (w) => {
      const e = w.deviceCerts.devices.find((d) => d && d.clientId === clientId);
      if (!e || !e.previousFingerprint256 || String(e.fingerprint256 || '').toUpperCase() !== current) return;
      retired = String(e.previousFingerprint256).toUpperCase();
      delete e.previousFingerprint256;
      delete e.previousValidUntil;
      e.updatedAt = new Date(now()).toISOString();
    });
    if (retired) {
      sweepSessions();
      log.info && log.info('[registry] ' + clientId + ' switched to ' + current + '; retired ' + retired);
    }
    return retired;
  }

  /** Removes grace-period predecessors whose time is over; returns [{clientId, retiredFingerprint256}]. */
  function expireGracePeriods() {
    const s = read(['deviceCerts']);
    const t = now();
    const due = s.deviceCerts.devices.filter((d) => d && d.previousFingerprint256 && !(Date.parse(d.previousValidUntil || '') > t));
    if (!due.length) return [];
    const out = [];
    files.updateBrokerFiles(brokerDir, ['deviceCerts'], (w) => {
      for (const e of w.deviceCerts.devices) {
        if (!e || !e.previousFingerprint256 || Date.parse(e.previousValidUntil || '') > t) continue;
        out.push({ clientId: e.clientId, retiredFingerprint256: String(e.previousFingerprint256).toUpperCase() });
        delete e.previousFingerprint256;
        delete e.previousValidUntil;
      }
    });
    return out;
  }

  /** Closes every live session whose certificate certPolicy no longer accepts. */
  function sweepSessions() {
    const live = sessions.list();
    if (!live.length) return { checked: 0, disconnected: 0 };
    const s = read(['deviceCerts', 'revoked']);
    const revoked = revokedSet(s.revoked);
    const byId = new Map(s.deviceCerts.devices.filter(Boolean).map((d) => [d.clientId, d]));
    let disconnected = 0;
    const closed = new Set();
    for (const session of live) {
      if (closed.has(session.clientId)) continue;
      if (identity && identity.isBlocked(session.clientId)) {
        disconnected += sessions.disconnect(session.clientId, 'identity_blocked');
        closed.add(session.clientId);
        continue;
      }
      if (!session.fingerprint256) continue; // non-TLS sessions are not managed here
      const verdict = evaluatePeer({ entry: byId.get(session.clientId), revoked, peer: { fingerprint256: session.fingerprint256, subjectCN: session.subjectCN }, now: now() });
      if (!verdict.ok) {
        disconnected += sessions.disconnect(session.clientId, verdict.reason);
        closed.add(session.clientId);
      }
    }
    return { checked: live.length, disconnected };
  }

  return { registerClient, updateAcl, revokeClient, getClient, listClients, sweepSessions, evaluateClient, retirePrevious, expireGracePeriods };
}

module.exports = { createRegistry, ServiceError, PROVISIONING_SOURCE, validTopicFilter, MAX_GRACE_SECONDS };
