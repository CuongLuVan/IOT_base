// MQTT client provisioning state (services/mqttProvisioning). Idempotent like the other migrations.
exports.up = async function (knex) {
  if (await knex.schema.hasTable('mqtt_client_provisioning')) return;
  await knex.schema.createTable('mqtt_client_provisioning', (t) => {
    t.increments('provisioning_id').primary();
    t.string('idempotency_key', 160).notNullable().unique();
    t.string('client_id', 64).notNullable().index();
    // = client_id while PENDING / ISSUED / retryable FAILED, NULL otherwise:
    // at most one operation in flight per clientId.
    t.string('inflight_client_id', 64).nullable().unique();
    t.string('kind', 16).notNullable();              // device | service | account
    t.string('key_mode', 24).notNullable();          // csr | server_generated
    t.string('operation', 16).notNullable();         // register | renew | rotate
    t.string('profile', 16).notNullable();           // PKI profile
    t.string('status', 16).notNullable().index();    // PENDING | ISSUED | ACTIVE | FAILED | REVOKED
    t.integer('generation').notNullable().defaultTo(1);
    t.integer('validity_days').nullable();
    t.text('csr_pem').notNullable();
    t.text('certificate_pem').nullable();
    t.text('ca_chain_pem').nullable();
    t.text('trust_anchor_pem').nullable();
    t.string('serial', 64).nullable();
    t.string('fingerprint256', 95).nullable().index();
    t.timestamp('not_after').nullable();
    t.string('previous_fingerprint256', 95).nullable();
    t.integer('grace_seconds').notNullable().defaultTo(0);
    t.text('acl_json').nullable();
    t.tinyint('acl_synced').notNullable().defaultTo(0);
    t.string('label', 120).nullable();
    t.text('metadata_json').nullable();              // non-secret business data (device topics, owner)
    // AES-256-GCM (PROVISIONING_SEAL_KEY): server-generated key until handover,
    // HMAC key / legacy password for retries, account key (custody).
    t.text('sealed_secrets').nullable();
    t.string('handover_hash', 64).nullable().unique();
    t.timestamp('handover_expires_at').nullable();
    t.integer('handover_claims').notNullable().defaultTo(0);
    t.timestamp('handover_confirmed_at').nullable();
    t.integer('mqtt_microservice_id').unsigned().nullable().index();
    t.integer('attempts').notNullable().defaultTo(0);
    t.tinyint('retryable').notNullable().defaultTo(0);
    t.string('failed_stage', 16).nullable();
    t.string('last_error', 255).nullable();
    t.timestamp('next_retry_at').nullable();
    t.string('broker_config_version', 32).nullable();
    t.timestamp('broker_confirmed_at').nullable();
    t.timestamp('revoke_requested_at').nullable();
    t.string('revoke_reason', 64).nullable();
    t.string('revoked_by', 40).nullable();
    t.timestamp('revoked_at').nullable();
    t.tinyint('pki_revoked').notNullable().defaultTo(0);
    t.string('created_by', 40).notNullable();
    t.timestamp('created_at').defaultTo(knex.fn.now());
    t.timestamp('updated_at').defaultTo(knex.fn.now());
    t.index(['client_id', 'status']);
  });
};

exports.down = async function (knex) {
  await knex.schema.dropTableIfExists('mqtt_client_provisioning');
};
