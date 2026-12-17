'use strict';

/**
 * Persistence of MQTT client provisioning operations (table
 * mqtt_client_provisioning, migration 20261218090000_mqtt_provisioning.js).
 *
 * One row per operation (register / renew / rotate) of one clientId:
 *   PENDING  row written, certificate not yet signed
 *   ISSUED   certificate signed by the PKI, broker not yet confirmed
 *   ACTIVE   broker confirmed the registration (the only state reported as success)
 *   FAILED   a step failed; retryable rows are resumed by the reconciler
 *   REVOKED  revoked, or superseded by a newer ACTIVE row of the same clientId
 *
 * Duplicates are prevented by two unique columns:
 *   idempotency_key     a repeated request resumes / replays its own row
 *   inflight_client_id  = client_id while an operation is PENDING / ISSUED /
 *                         retryable FAILED, NULL otherwise: at most one
 *                         operation in flight per clientId.
 */
const STATUSES = Object.freeze({ PENDING: 'PENDING', ISSUED: 'ISSUED', ACTIVE: 'ACTIVE', FAILED: 'FAILED', REVOKED: 'REVOKED' });
const TABLE = 'mqtt_client_provisioning';

class StoreConflict extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

function classifyUniqueError(error) {
  const text = String(error && (error.sqlMessage || error.message) || '');
  if (!/UNIQUE|Duplicate entry|ER_DUP_ENTRY|SQLITE_CONSTRAINT/i.test(text + (error && error.code))) return null;
  if (/inflight_client_id/.test(text)) return new StoreConflict('client_busy', 'Another provisioning operation is in progress for this clientId.');
  return new StoreConflict('duplicate_idempotency', 'Idempotency key already used.');
}

const toDate = (v) => (v == null ? null : v instanceof Date ? v : new Date(v));

function createKnexStore(knex) {
  const table = () => knex(TABLE);
  const decode = (row) => row || null;

  return {
    async insert(row) {
      try {
        const ids = await table().insert(row);
        return this.get(Array.isArray(ids) ? ids[0] : ids);
      } catch (error) {
        throw classifyUniqueError(error) || error;
      }
    },
    async get(id) { return decode(await table().where({ provisioning_id: id }).first()); },
    async findByIdempotencyKey(key) { return decode(await table().where({ idempotency_key: key }).first()); },
    async findByHandoverHash(hash) { return decode(await table().where({ handover_hash: hash }).first()); },
    /** Optimistic update: applies only while the row still has one of fromStatuses. */
    async update(id, patch, { fromStatuses = null } = {}) {
      let q = table().where({ provisioning_id: id });
      if (fromStatuses) q = q.whereIn('status', fromStatuses);
      try {
        const count = await q.update(Object.assign({}, patch, { updated_at: new Date() }));
        return count ? this.get(id) : null;
      } catch (error) {
        throw classifyUniqueError(error) || error;
      }
    },
    async latestActive(clientId) {
      return decode(await table().where({ client_id: clientId, status: STATUSES.ACTIVE }).orderBy('generation', 'desc').first());
    },
    async latest(clientId) {
      return decode(await table().where({ client_id: clientId }).orderBy('provisioning_id', 'desc').first());
    },
    async listByClient(clientId) {
      return table().where({ client_id: clientId }).orderBy('provisioning_id', 'desc');
    },
    async listByStatus(statuses, { limit = 100 } = {}) {
      return table().whereIn('status', statuses).orderBy('provisioning_id', 'asc').limit(limit);
    },
  };
}

/** Same contract in memory (tests, and a single-process dev setup). */
function createMemoryStore() {
  const rows = [];
  let nextId = 1;
  const copy = (r) => (r ? Object.assign({}, r) : null);

  function checkUnique(candidate, selfId) {
    for (const r of rows) {
      if (r.provisioning_id === selfId) continue;
      if (candidate.idempotency_key && r.idempotency_key === candidate.idempotency_key) throw new StoreConflict('duplicate_idempotency', 'Idempotency key already used.');
      if (candidate.inflight_client_id && r.inflight_client_id === candidate.inflight_client_id) throw new StoreConflict('client_busy', 'Another provisioning operation is in progress for this clientId.');
    }
  }

  return {
    rows,
    async insert(row) {
      checkUnique(row, null);
      const stored = Object.assign({ provisioning_id: nextId++, created_at: new Date(), updated_at: new Date() }, row);
      rows.push(stored);
      return copy(stored);
    },
    async get(id) { return copy(rows.find((r) => r.provisioning_id === id)); },
    async findByIdempotencyKey(key) { return copy(rows.find((r) => r.idempotency_key === key)); },
    async findByHandoverHash(hash) { return copy(rows.find((r) => r.handover_hash === hash)); },
    async update(id, patch, { fromStatuses = null } = {}) {
      const row = rows.find((r) => r.provisioning_id === id);
      if (!row || (fromStatuses && !fromStatuses.includes(row.status))) return null;
      const next = Object.assign({}, row, patch, { updated_at: new Date() });
      checkUnique(next, id);
      Object.assign(row, next);
      return copy(row);
    },
    async latestActive(clientId) {
      return copy(rows.filter((r) => r.client_id === clientId && r.status === STATUSES.ACTIVE).sort((a, b) => b.generation - a.generation)[0]);
    },
    async latest(clientId) {
      return copy(rows.filter((r) => r.client_id === clientId).sort((a, b) => b.provisioning_id - a.provisioning_id)[0]);
    },
    async listByClient(clientId) {
      return rows.filter((r) => r.client_id === clientId).sort((a, b) => b.provisioning_id - a.provisioning_id).map(copy);
    },
    async listByStatus(statuses, { limit = 100 } = {}) {
      return rows.filter((r) => statuses.includes(r.status)).slice(0, limit).map(copy);
    },
  };
}

module.exports = { STATUSES, TABLE, StoreConflict, createKnexStore, createMemoryStore, toDate };
