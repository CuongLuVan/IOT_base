// Device pairing, ownership, sharing and energy history (services/deviceAccess,
// services/energy). Idempotent: hasTable / hasColumn checks, like the other migrations.

async function addColumnIfMissing(knex, tableName, columnName, addColumn) {
  if (await knex.schema.hasTable(tableName) && !(await knex.schema.hasColumn(tableName, columnName))) {
    await knex.schema.alterTable(tableName, addColumn);
  }
}

exports.up = async function (knex) {
  // One row per (device, account). The owner also stays in mqtt_microservice.mqtt_user.
  if (!(await knex.schema.hasTable('device_access'))) {
    await knex.schema.createTable('device_access', (t) => {
      t.increments('device_access_id').primary();
      t.integer('mqtt_microservice_id').unsigned().notNullable().index();
      t.string('account_key', 40).notNullable().index();   // admin_<id> | customer_<id>
      t.string('role', 16).notNullable();                   // owner | manager | control | view
      t.string('status', 16).notNullable().defaultTo('active').index(); // active | revoked
      t.string('granted_by', 40).nullable();
      t.string('source', 16).notNullable().defaultTo('pairing'); // pairing | invite | transfer | legacy
      t.timestamp('created_at').defaultTo(knex.fn.now());
      t.timestamp('updated_at').nullable();
      t.timestamp('revoked_at').nullable();
      t.string('revoked_by', 40).nullable();
      t.index(['mqtt_microservice_id', 'account_key', 'status']);
    });
  }
  // Single-use invitation tokens; only the SHA-256 of the token is stored.
  if (!(await knex.schema.hasTable('device_invitations'))) {
    await knex.schema.createTable('device_invitations', (t) => {
      t.increments('device_invitation_id').primary();
      t.integer('mqtt_microservice_id').unsigned().notNullable().index();
      t.string('token_hash', 64).notNullable().unique();
      t.string('role', 16).notNullable();                   // manager | control | view | owner (transfer)
      t.string('created_by', 40).notNullable();
      t.string('invitee_hint', 120).nullable();             // e-mail / name shown to the inviter only
      t.string('status', 16).notNullable().defaultTo('pending').index(); // pending | accepted | cancelled
      t.timestamp('expires_at').notNullable();
      t.string('accepted_by', 40).nullable();
      t.timestamp('accepted_at').nullable();
      t.timestamp('created_at').defaultTo(knex.fn.now());
    });
  }
  // Pairing attempts: the server proves the claimant knows the device password
  // by getting a status reply to {"com":2,"pa":...} from the device itself.
  if (!(await knex.schema.hasTable('device_pairings'))) {
    await knex.schema.createTable('device_pairings', (t) => {
      t.increments('device_pairing_id').primary();
      t.string('account_key', 40).notNullable().index();
      t.string('mqtt_id', 40).notNullable();
      t.string('mqtt_pub', 40).notNullable();
      t.string('mqtt_sub', 40).notNullable();
      t.string('status', 16).notNullable().index();         // confirmed | failed
      t.string('error', 255).nullable();
      t.integer('mqtt_microservice_id').unsigned().nullable();
      t.timestamp('created_at').defaultTo(knex.fn.now());
    });
  }
  await addColumnIfMissing(knex, 'mqtt_microservice', 'claimed_at', (t) => t.timestamp('claimed_at').nullable());

  // Energy history of devices with power-metering hardware (services/energy).
  if (!(await knex.schema.hasTable('energy_readings'))) {
    await knex.schema.createTable('energy_readings', (t) => {
      t.bigIncrements('energy_reading_id').primary();
      t.integer('mqtt_microservice_id').unsigned().notNullable();
      t.timestamp('recorded_at').notNullable();
      t.double('voltage').nullable();        // V
      t.double('current').nullable();        // A
      t.double('power').nullable();          // W
      t.double('power_factor').nullable();
      t.double('frequency').nullable();      // Hz
      t.double('meter_kwh').nullable();      // device counter, kWh (if the meter has one)
      t.double('delta_kwh').notNullable().defaultTo(0); // energy since the previous reading
      t.string('source', 16).notNullable().defaultTo('meter'); // meter | integrated
      t.index(['mqtt_microservice_id', 'recorded_at']);
    });
  }
  if (!(await knex.schema.hasTable('energy_settings'))) {
    await knex.schema.createTable('energy_settings', (t) => {
      t.integer('mqtt_microservice_id').unsigned().primary();
      t.text('tariff').nullable();           // JSON, services/energy/tariff.js
      t.double('max_power_w').nullable();    // alert above
      t.double('min_voltage').nullable();
      t.double('max_voltage').nullable();
      t.double('max_current').nullable();
      t.double('daily_kwh_limit').nullable();
      t.timestamp('updated_at').nullable();
      t.string('updated_by', 40).nullable();
    });
  }
  if (!(await knex.schema.hasTable('energy_alerts'))) {
    await knex.schema.createTable('energy_alerts', (t) => {
      t.bigIncrements('energy_alert_id').primary();
      t.integer('mqtt_microservice_id').unsigned().notNullable().index();
      t.string('kind', 24).notNullable();    // over_power | over_current | under_voltage | over_voltage | daily_limit | spike
      t.double('value').nullable();
      t.double('threshold').nullable();
      t.string('message', 255).nullable();
      t.timestamp('raised_at').notNullable();
      t.timestamp('acknowledged_at').nullable();
      t.string('acknowledged_by', 40).nullable();
    });
  }
};

exports.down = async function (knex) {
  for (const t of ['energy_alerts', 'energy_settings', 'energy_readings', 'device_pairings', 'device_invitations', 'device_access']) {
    await knex.schema.dropTableIfExists(t);
  }
  if (await knex.schema.hasColumn('mqtt_microservice', 'claimed_at')) {
    await knex.schema.alterTable('mqtt_microservice', (t) => t.dropColumn('claimed_at'));
  }
};
