'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

/**
 * Renewal state of every client, kept by the broker host in
 * registry-data/renewals.json (written atomically: temp file + rename).
 *
 *   clients[clientId] = {
 *     state            ok | due | requested | issued | switched | failed | expired | recovery_pending
 *     currentFingerprint256, currentNotAfter, lastSeenAt     from the last MQTT / gateway authentication
 *     requested        { by, at, rotateKey }                   admin asked for a renewal
 *     lastRequestId, lastRequestFrom                         last gateway request and the certificate it came from
 *     issued           { fingerprint256, notAfter, serial, operation, graceUntil, at, previousFingerprint256 }
 *     switchedAt, attempts, lastError { code, message, at }, reported { state, error, at }
 *     recoveryTicket   { fingerprint256, expiresAt, createdBy, createdAt, usedAt? }
 *   }
 *   journal: [{ seq, at, clientId, type, ... }]   issued | switched | failed | requested | recovery_ticket |
 *                                                 recovered | grace_expired; web_manager reads it with ?since=seq
 *
 * Only certificates, fingerprints and dates are stored here: never a private
 * key, an HMAC key or an Ascon key.
 */
const MAX_JOURNAL = 2000;
const MAX_ERROR = 160;

function createRenewalStore({ dir, now = () => Date.now(), log = console }) {
  const file = path.join(dir, 'renewals.json');
  let data = null;

  function load() {
    if (data) return data;
    try {
      data = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
      if (e.code !== 'ENOENT') log.error && log.error('[renewal] ' + file + ' unreadable, starting empty: ' + e.message);
      data = null;
    }
    if (!data || typeof data !== 'object') data = {};
    if (!data.clients || typeof data.clients !== 'object') data.clients = {};
    if (!Array.isArray(data.journal)) data.journal = [];
    if (!Number.isInteger(data.seq)) data.seq = 0;
    return data;
  }

  function save() {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = file + '.' + process.pid + '.' + crypto.randomBytes(4).toString('hex') + '.tmp';
    const fd = fs.openSync(tmp, 'w', 0o600);
    try {
      fs.writeSync(fd, JSON.stringify(data, null, 1));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
  }

  const iso = () => new Date(now()).toISOString();

  function client(clientId) {
    const d = load();
    if (!d.clients[clientId]) d.clients[clientId] = { state: 'ok', attempts: 0 };
    return d.clients[clientId];
  }

  function event(clientId, type, extra = {}) {
    const d = load();
    d.seq += 1;
    d.journal.push(Object.assign({ seq: d.seq, at: iso(), clientId, type }, extra));
    if (d.journal.length > MAX_JOURNAL) d.journal.splice(0, d.journal.length - MAX_JOURNAL);
  }

  function update(clientId, mutate, ev) {
    const c = client(clientId);
    mutate(c);
    if (ev) event(clientId, ev.type, ev.extra);
    save();
    return Object.assign({}, c);
  }

  return {
    get: (clientId) => {
      const c = load().clients[clientId];
      return c ? JSON.parse(JSON.stringify(c)) : null;
    },
    all: () => JSON.parse(JSON.stringify(load().clients)),
    since(seq = 0, limit = 500) {
      const d = load();
      const events = d.journal.filter((e) => e.seq > seq).slice(0, limit);
      return { seq: d.seq, events, truncated: d.journal.length > 0 && d.journal[0].seq > seq + 1 };
    },

    /** Called on every successful authentication; writes only when something changed (or once an hour). */
    noteSeen(clientId, { fingerprint256, notAfter, reason }) {
      const c = client(clientId);
      const changed = c.currentFingerprint256 !== fingerprint256 || c.currentNotAfter !== notAfter;
      const stale = !c.lastSeenAt || now() - Date.parse(c.lastSeenAt) > 3600000;
      if (!changed && !stale) return false;
      c.currentFingerprint256 = fingerprint256;
      c.currentNotAfter = notAfter;
      c.lastSeenAt = iso();
      c.lastSeenReason = reason;
      save();
      return true;
    },

    markRequested(clientId, { by, rotateKey = null }) {
      return update(clientId, (c) => {
        c.requested = { by: String(by || 'admin').slice(0, 64), at: iso(), rotateKey };
        if (!['issued'].includes(c.state)) c.state = 'requested';
      }, { type: 'requested', extra: { by } });
    },

    markAttempt(clientId, { requestId, fromFingerprint256 }) {
      return update(clientId, (c) => {
        c.attempts = (c.attempts || 0) + 1;
        c.lastAttemptAt = iso();
        c.lastRequestId = requestId;
        c.lastRequestFrom = fromFingerprint256;
      });
    },

    markIssued(clientId, issued) {
      return update(clientId, (c) => {
        c.state = 'issued';
        c.issued = Object.assign({ at: iso() }, issued);
        c.lastError = null;
        c.attempts = 0;
        delete c.requested;
      }, { type: issued.recovery ? 'recovered' : 'issued', extra: {
        fingerprint256: issued.fingerprint256, previousFingerprint256: issued.previousFingerprint256, notAfter: issued.notAfter,
        serial: issued.serial, operation: issued.operation, graceUntil: issued.graceUntil, kind: issued.kind,
      } });
    },

    markSwitched(clientId, { fingerprint256, retiredFingerprint256 }) {
      return update(clientId, (c) => {
        c.state = 'switched';
        c.switchedAt = iso();
      }, { type: 'switched', extra: { fingerprint256, retiredFingerprint256 } });
    },

    markGraceExpired(clientId, { retiredFingerprint256 }) {
      return update(clientId, () => {}, { type: 'grace_expired', extra: { retiredFingerprint256 } });
    },

    markFailed(clientId, { code, message }) {
      return update(clientId, (c) => {
        c.state = c.state === 'issued' ? 'issued' : 'failed';
        c.lastError = { code: String(code || 'error').slice(0, 48), message: String(message || '').slice(0, MAX_ERROR), at: iso() };
      }, { type: 'failed', extra: { code } });
    },

    markReported(clientId, { state, error }) {
      return update(clientId, (c) => {
        c.reported = { state: String(state).slice(0, 24), error: error ? String(error).slice(0, MAX_ERROR) : null, at: iso() };
        if (state === 'failed' && c.state !== 'issued') c.state = 'failed';
      }, state === 'failed' ? { type: 'failed', extra: { code: 'client_reported', message: error ? String(error).slice(0, MAX_ERROR) : null } } : null);
    },

    setRecoveryTicket(clientId, ticket) {
      return update(clientId, (c) => {
        c.recoveryTicket = ticket;
        c.state = 'recovery_pending';
      }, { type: 'recovery_ticket', extra: { fingerprint256: ticket.fingerprint256, expiresAt: ticket.expiresAt, createdBy: ticket.createdBy } });
    },

    useRecoveryTicket(clientId) {
      return update(clientId, (c) => { if (c.recoveryTicket) c.recoveryTicket.usedAt = iso(); });
    },
  };
}

module.exports = { createRenewalStore };
