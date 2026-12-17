'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { ServiceError } = require('./errors.js');

/**
 * Server-side idempotency: run(key, request, fn) executes fn once per key and
 * returns the stored result for every later call with the same key and the
 * same request. The same key with a different request is a 409. Concurrent
 * calls with one key share the running promise. Only successful results are
 * kept, so a failed attempt can be retried with the same key.
 *
 * Persisted as JSON (atomic rename) when `file` is given; entries expire after ttlMs.
 */
function requestHash(request) {
  return crypto.createHash('sha256').update(JSON.stringify(request === undefined ? null : request)).digest('hex');
}

function createIdempotencyStore({ file = null, ttlMs = 7 * 24 * 3600 * 1000, now = Date.now } = {}) {
  let entries = {};
  if (file && fs.existsSync(file)) {
    try { entries = JSON.parse(fs.readFileSync(file, 'utf8')).entries || {}; } catch (e) {
      throw new Error('Idempotency store ' + file + ' is unreadable: ' + e.message);
    }
  }
  const running = new Map();

  function persist() {
    if (!file) return;
    const cutoff = now() - ttlMs;
    for (const [k, v] of Object.entries(entries)) if (v.at < cutoff) delete entries[k];
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.' + process.pid + '.' + crypto.randomBytes(4).toString('hex') + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ entries }), { mode: 0o600 });
    fs.renameSync(tmp, file);
  }

  async function run(key, request, fn) {
    if (!key) return fn();
    const hash = requestHash(request);
    const stored = entries[key];
    if (stored && stored.at >= now() - ttlMs) {
      if (stored.hash !== hash) throw new ServiceError(409, 'idempotency_conflict', 'Idempotency-Key was already used for a different request.', { retryable: false });
      return Object.assign({}, stored.result, { replayed: true });
    }
    if (running.has(key)) {
      const current = running.get(key);
      if (current.hash !== hash) throw new ServiceError(409, 'idempotency_conflict', 'Idempotency-Key is in use by a different request.', { retryable: false });
      return current.promise;
    }
    const promise = (async () => {
      const result = await fn();
      entries[key] = { hash, at: now(), result };
      persist();
      return result;
    })();
    running.set(key, { hash, promise });
    try {
      return await promise;
    } finally {
      running.delete(key);
    }
  }

  return { run, size: () => Object.keys(entries).length };
}

module.exports = { createIdempotencyStore, requestHash };
