'use strict';

/**
 * Decides whether a client certificate may be used for a clientId. Shared by
 * the broker's connect check (MqttBroker1885.js) and the session sweep that
 * disconnects sessions whose certificate was revoked or replaced.
 *
 *   entry   mqtt_device_certs.json item for the clientId
 *           { fingerprint256, previousFingerprint256?, previousValidUntil? }
 *           (legacy: fingerprint / subjectCN)
 *   revoked Set of revoked fingerprint256 values (upper case), mqtt_revoked.json
 *   peer    { fingerprint256, subjectCN }
 *
 * previousFingerprint256 lets a renewed / rotated backend keep its current
 * session until previousValidUntil, so instances can reload without downtime.
 */
const norm = (v) => (typeof v === 'string' ? v.toUpperCase() : '');

function revokedSet(value) {
  const list = value && Array.isArray(value.certificates) ? value.certificates : [];
  return new Set(list.map((c) => norm(c && c.fingerprint256)).filter(Boolean));
}

function evaluatePeer({ entry, revoked, peer, now = Date.now() }) {
  const fingerprint = norm(peer && peer.fingerprint256);
  if (!peer) return { ok: false, reason: 'no_client_certificate' };
  if (fingerprint && revoked && revoked.has(fingerprint)) return { ok: false, reason: 'certificate_revoked' };
  if (!entry) return { ok: false, reason: 'unknown_client' };
  if (fingerprint && norm(entry.fingerprint256) === fingerprint) return { ok: true, reason: 'current' };
  if (fingerprint && norm(entry.previousFingerprint256) === fingerprint) {
    const until = Date.parse(entry.previousValidUntil || '');
    return Number.isFinite(until) && now < until ? { ok: true, reason: 'previous_in_grace' } : { ok: false, reason: 'certificate_superseded' };
  }
  // Legacy entries written before fingerprints were mandatory.
  if (!entry.fingerprint256) {
    if (fingerprint && norm(entry.fingerprint) === fingerprint) return { ok: true, reason: 'legacy_fingerprint' };
    if (entry.subjectCN && peer.subjectCN === entry.subjectCN) return { ok: true, reason: 'legacy_subject' };
  }
  return { ok: false, reason: 'fingerprint_mismatch' };
}

module.exports = { evaluatePeer, revokedSet };
