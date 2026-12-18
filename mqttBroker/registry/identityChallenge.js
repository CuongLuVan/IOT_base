'use strict';
const crypto = require('crypto');

/**
 * Application-level challenge-response over MQTT (anti-replay, liveness).
 *
 *   broker -> device  <prefix>/<clientId>/challenge
 *                     {"v":1,"alg":"hmac-sha256","sid":"<session>","nonce":"<32 hex>","exp":<ms>}
 *   device -> broker  <prefix>/<clientId>/response
 *                     {"v":1,"sid":"<session>","nonce":"<same>","counter":<uint>,"mac":"<64 hex>"}
 *   mac = HMAC-SHA256(messageAuthKey, "iot-identity-v1|" + clientId + "|" + sid + "|" + nonce + "|" + counter)
 *
 * What it proves: the responder holds the identity's HMAC key NOW, in THIS
 * session. Nonces are random, single-use, bound to the session and expire, so a
 * recorded response (or a recorded publish replayed later) is refused.
 *
 * What it does NOT prove: WHICH device holds the key. A clone with the copied
 * firmware and key computes exactly the same answer; challenge-response with a
 * copied key cannot tell two devices apart. Only the "counter" field adds a
 * clone signal: each device persists its own counter and increments it on every
 * answer, so two devices sharing an identity eventually send a counter that is
 * not greater than the last one seen (counter_regression -> alert). A device
 * whose storage was erased does the same: it is an alert for an administrator,
 * never an automatic lock-out. Telling devices apart cryptographically needs a
 * key that cannot be copied (secure element / eFuse-protected key, see
 * docs/IOT_IDENTITY_CLONING.md).
 *
 * Modes (mqtt_identity_guard.json challenge.mode, clients: ["id", ...] or ["*"]):
 *   off      nothing is sent
 *   monitor  challenge sent when the client subscribes to its challenge topic;
 *            failures / timeouts are recorded and alerted, the session stays
 *   enforce  the client must subscribe and answer within timeoutSeconds, else
 *            its session is closed (only for firmware that implements it)
 * Keys are read from mqtt_message_auth.json at use time and never logged.
 */
const DOMAIN = 'iot-identity-v1';
const NONCE = /^[0-9a-f]{32}$/;
const MAC = /^[0-9a-f]{64}$/;

function macInput(clientId, sid, nonce, counter) {
  return DOMAIN + '|' + clientId + '|' + sid + '|' + nonce + '|' + counter;
}

/** Reference implementation for clients (Node services, tests, firmware authors). */
function computeResponse(secret, clientId, challenge, counter) {
  const mac = crypto.createHmac('sha256', String(secret)).update(macInput(clientId, challenge.sid, challenge.nonce, counter)).digest('hex');
  return { v: 1, sid: challenge.sid, nonce: challenge.nonce, counter, mac };
}

function topicsOf(prefix, clientId) {
  return { challenge: prefix + '/' + clientId + '/challenge', response: prefix + '/' + clientId + '/response' };
}

/** Parses "<prefix>/<clientId>/<kind>"; null when the topic is not an identity topic. */
function parseTopic(prefix, topic) {
  if (typeof topic !== 'string' || topic.indexOf(prefix + '/') !== 0) return null;
  const parts = topic.split('/');
  if (parts.length !== 3) return { invalid: true };
  return { clientId: parts[1], kind: parts[2] };
}

function createChallengeManager({ guard, keyOf, publish, disconnect, now = () => Date.now(), log = console, setTimer = setTimeout, clearTimer = clearTimeout }) {
  // clientId -> { sessionId, pending: Map(nonce -> expiresAt), used: Map(nonce -> at), timer, interval, verifiedAt }
  const state = new Map();

  const cfg = () => guard.config().challenge;
  const prefix = () => cfg().topicPrefix;
  function inScope(clientId) {
    const c = cfg();
    return c.mode !== 'off' && (c.clients.includes('*') || c.clients.includes(clientId));
  }

  function clearState(clientId) {
    const s = state.get(clientId);
    if (!s) return;
    if (s.timer) clearTimer(s.timer);
    if (s.interval) clearTimer(s.interval);
    state.delete(clientId);
  }

  function arm(clientId, sessionId, why) {
    const s = state.get(clientId);
    if (!s || s.sessionId !== sessionId) return;
    if (s.timer) clearTimer(s.timer);
    s.timer = setTimer(() => onTimeout(clientId, sessionId, why), cfg().timeoutSeconds * 1000);
    if (s.timer && s.timer.unref) s.timer.unref();
  }

  function onTimeout(clientId, sessionId, why) {
    const s = state.get(clientId);
    if (!s || s.sessionId !== sessionId) return;
    s.timer = null;
    if (s.verifiedAt && why === 'connect') return;
    const enforce = cfg().mode === 'enforce';
    guard.record(clientId, 'challenge_timeout', 'warning', { sessionId, detail: why === 'connect' ? 'client did not subscribe to its challenge topic' : 'no valid answer in time' });
    if (enforce) {
      clearState(clientId);
      disconnect(clientId, 'identity_challenge_timeout');
    }
  }

  /** Broker: client connected. In enforce mode the client must subscribe within the timeout. */
  function onConnected(clientId, sessionId) {
    clearState(clientId);
    if (!inScope(clientId)) return;
    state.set(clientId, { sessionId, pending: new Map(), used: new Map(), timer: null, interval: null, verifiedAt: null });
    arm(clientId, sessionId, 'connect');
  }

  function onDisconnected(clientId, sessionId) {
    const s = state.get(clientId);
    if (s && s.sessionId === sessionId) clearState(clientId);
  }

  /** Broker: a client subscribed to a topic. Its own challenge topic triggers a challenge. */
  function onSubscribed(clientId, topic) {
    const s = state.get(clientId);
    if (!s || topic !== topicsOf(prefix(), clientId).challenge) return;
    issue(clientId);
    const every = cfg().intervalSeconds;
    if (every > 0 && !s.interval) {
      s.interval = setInterval(() => issue(clientId), every * 1000);
      if (s.interval.unref) s.interval.unref();
    }
  }

  function issue(clientId) {
    const s = state.get(clientId);
    if (!s) return null;
    const t = now();
    for (const [n, exp] of s.pending) if (exp <= t) s.pending.delete(n);
    if (s.pending.size >= 4) return null; // client not answering: no flood
    const nonce = crypto.randomBytes(16).toString('hex');
    const exp = t + cfg().timeoutSeconds * 1000;
    s.pending.set(nonce, exp);
    const challenge = { v: 1, alg: 'hmac-sha256', sid: s.sessionId, nonce, exp };
    publish(topicsOf(prefix(), clientId).challenge, JSON.stringify(challenge));
    arm(clientId, s.sessionId, 'answer');
    return challenge;
  }

  /**
   * Broker: the client published on its response topic. Returns
   * { ok, reason }. The message is consumed by the broker (not forwarded).
   */
  function handleResponse(clientId, sessionId, payload, { remote = null } = {}) {
    const s = state.get(clientId);
    if (!s || s.sessionId !== sessionId) return { ok: false, reason: 'no_challenge' };
    let msg = null;
    try { msg = JSON.parse(Buffer.isBuffer(payload) ? payload.toString('utf8') : String(payload)); } catch (e) { msg = null; }
    const fail = (reason, severity = 'warning') => {
      guard.record(clientId, reason === 'replayed_nonce' ? 'challenge_replay' : 'challenge_failed', severity, { sessionId, remote, detail: reason });
      if (cfg().mode === 'enforce') { clearState(clientId); disconnect(clientId, 'identity_challenge_failed'); }
      return { ok: false, reason };
    };
    if (!msg || typeof msg !== 'object' || !NONCE.test(String(msg.nonce)) || typeof msg.mac !== 'string' || !MAC.test(msg.mac.toLowerCase())) return fail('malformed');
    if (msg.sid !== sessionId) return fail('wrong_session');
    const t = now();
    if (s.used.has(msg.nonce)) return fail('replayed_nonce', 'critical');
    const exp = s.pending.get(msg.nonce);
    if (!exp) return fail('unknown_nonce');
    s.pending.delete(msg.nonce);
    s.used.set(msg.nonce, t);
    for (const [n, at] of s.used) if (t - at > 3600000) s.used.delete(n);
    if (exp <= t) return fail('expired');
    const counter = Number(msg.counter);
    if (!Number.isSafeInteger(counter) || counter < 0) return fail('bad_counter');
    const secret = keyOf(clientId);
    if (!secret) return fail('no_key');
    const expected = crypto.createHmac('sha256', String(secret)).update(macInput(clientId, sessionId, msg.nonce, counter)).digest();
    const given = Buffer.from(msg.mac.toLowerCase(), 'hex');
    if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return fail('bad_mac');
    s.verifiedAt = t;
    if (s.timer && !s.pending.size) { clearTimer(s.timer); s.timer = null; }
    // Possession of the key is proven; a regressing counter means another holder.
    const fresh = guard.recordCounter(clientId, counter, { sessionId, remote });
    guard.record(clientId, 'challenge_ok', 'info', { sessionId, detail: 'counter ' + counter });
    return { ok: true, reason: fresh ? 'verified' : 'counter_regression' };
  }

  function stop() { Array.from(state.keys()).forEach(clearState); }

  return { inScope, onConnected, onDisconnected, onSubscribed, issue, handleResponse, topics: (clientId) => topicsOf(prefix(), clientId), parseTopic: (topic) => parseTopic(prefix(), topic), stop };
}

module.exports = { createChallengeManager, computeResponse, identityTopics: topicsOf, parseIdentityTopic: parseTopic, CHALLENGE_DOMAIN: DOMAIN };
