'use strict';
const { createDb } = require('./db');

async function migrate(db) {
  const has = (t) => db.schema.hasTable(t);
  const make = async (name, fn) => { if (!(await has(name))) await db.schema.createTable(name, fn); };
  const ts = (t, col = 'created_at') => t.string(col, 32).notNullable();

  await make('offices', (t) => {
    t.string('id', 64).primary(); t.string('name', 128).notNullable();
    t.string('timezone', 64).defaultTo('Asia/Ho_Chi_Minh');
    t.double('latitude'); t.double('longitude'); ts(t);
  });
  await make('zones', (t) => {
    t.string('id', 64).primary(); t.string('office_id', 64).notNullable().index();
    t.string('name', 128).notNullable(); t.string('timezone', 64).defaultTo('Asia/Ho_Chi_Minh');
    t.double('min_setpoint').notNullable().defaultTo(24); t.double('max_setpoint').notNullable().defaultTo(28);
    t.double('target_humidity').defaultTo(55); t.integer('min_adjustment_interval').notNullable().defaultTo(1800);
    t.integer('headcount').notNullable().defaultTo(0); // staff count used for participation ratio
    t.boolean('is_meeting_room').notNullable().defaultTo(false); ts(t);
  });
  await make('zone_settings', (t) => {
    t.string('zone_id', 64).primary();
    t.double('max_step'); t.integer('min_participants'); t.double('min_participation_ratio');
    t.double('consensus_threshold'); t.integer('feedback_window_min'); t.integer('sensor_stale_after_sec');
    t.integer('proposal_ttl_sec'); t.integer('max_reassign'); t.integer('snooze_duration_sec');
    t.integer('manual_override_pause_min'); t.double('reeval_temp_delta'); t.double('min_setpoint_diff');
    t.double('sensor_outlier_delta'); t.boolean('control_locked').defaultTo(false);
    t.string('override_until', 32); t.string('updated_by', 64); t.string('updated_at', 32);
  });
  await make('users', (t) => {
    t.string('id', 64).primary(); t.string('username', 64).notNullable().unique();
    t.string('display_name', 128); t.string('email', 191); t.string('password_hash', 128).notNullable();
    t.string('role', 16).notNullable().defaultTo('employee'); // admin|employee|ac_operator|auditor flag via can_audit
    t.boolean('can_audit').notNullable().defaultTo(false);
    t.string('zone_id', 64).index(); t.boolean('is_active').notNullable().defaultTo(true); ts(t);
  });
  await make('zone_operators', (t) => {
    t.string('zone_id', 64).notNullable(); t.string('user_id', 64).notNullable();
    t.integer('priority').notNullable().defaultTo(1); t.boolean('is_active').notNullable().defaultTo(true);
    t.primary(['zone_id', 'user_id']);
  });
  await make('user_zone_presence', (t) => {
    t.increments('id'); t.string('user_id', 64).notNullable().index(); t.string('zone_id', 64).notNullable();
    t.string('checked_in_at', 32).notNullable(); t.string('expires_at', 32).notNullable();
  });
  await make('sensors', (t) => {
    t.string('id', 64).primary(); t.string('zone_id', 64).notNullable().index();
    t.string('device_id', 64).notNullable().unique(); t.string('mqtt_topic', 191);
    t.string('location_label', 128); t.double('weight').notNullable().defaultTo(1);
    t.double('calibration_offset').notNullable().defaultTo(0); t.double('humidity_offset').notNullable().defaultTo(0);
    t.string('last_seen_at', 32); t.string('status', 16).notNullable().defaultTo('unknown'); // online|stale|offline|unknown
    t.double('last_battery');
  });
  await make('sensor_readings', (t) => {
    t.bigIncrements('id'); t.string('sensor_id', 64).notNullable(); t.string('zone_id', 64).notNullable();
    t.double('temperature'); t.double('humidity'); t.string('recorded_at', 32).notNullable();
    t.string('received_at', 32).notNullable(); t.string('data_quality', 16).notNullable().defaultTo('good');
    t.string('message_id', 128);
    t.index(['zone_id', 'recorded_at']); t.index(['sensor_id', 'recorded_at']); t.index(['sensor_id', 'message_id']);
  });
  await make('ingest_seen', (t) => { // long-window de-duplication (broker only guards 60s)
    t.string('dedupe_key', 191).primary(); t.bigInteger('seen_at_ms').notNullable().index();
  });
  await make('user_feedback', (t) => {
    t.string('id', 64).primary(); t.string('user_id', 64).notNullable().index(); t.string('zone_id', 64).notNullable();
    t.string('feeling', 16).notNullable(); t.integer('intensity').notNullable().defaultTo(0);
    t.text('comment'); t.text('normalized_comment'); t.string('ai_classification', 16); t.double('ai_confidence');
    t.string('status', 16).notNullable().defaultTo('active'); // active|withdrawn|superseded
    t.string('supersedes_id', 64); t.string('withdrawn_at', 32); ts(t);
    t.index(['zone_id', 'created_at']); t.index(['user_id', 'status']);
  });
  await make('ac_devices', (t) => {
    t.string('id', 64).primary(); t.string('zone_id', 64).notNullable().index(); t.string('device_id', 64).notNullable();
    t.string('integration_type', 16).notNullable().defaultTo('mqtt'); // mqtt|ir|modbus|api
    t.boolean('supports_feedback').notNullable().defaultTo(true);
    t.double('current_setpoint'); t.string('status', 16).notNullable().defaultTo('unknown');
    t.string('last_seen_at', 32); t.string('mqtt_topic', 191);
  });
  await make('climate_analysis', (t) => {
    t.bigIncrements('id'); t.string('zone_id', 64).notNullable(); t.double('temperature'); t.double('humidity');
    t.double('hot_ratio'); t.double('cold_ratio'); t.double('comfortable_ratio');
    t.integer('participant_count'); t.double('participation_ratio'); t.double('avg_intensity');
    t.double('confidence'); t.double('current_setpoint'); t.double('recommended_setpoint');
    t.string('consensus', 16); t.string('data_quality', 16); t.text('reason'); t.string('source', 16);
    t.text('details'); ts(t); t.index(['zone_id', 'created_at']);
  });
  await make('adjustment_proposals', (t) => {
    t.string('id', 64).primary(); t.string('zone_id', 64).notNullable().index();
    t.string('ac_device_id', 64); t.integer('analysis_id');
    t.double('current_setpoint'); t.double('recommended_setpoint'); t.double('room_temperature_at_creation');
    t.text('reason'); t.double('confidence'); t.string('status', 24).notNullable().index();
    t.integer('version').notNullable().defaultTo(0); t.string('assigned_user_id', 64);
    t.integer('reassign_count').notNullable().defaultTo(0); t.string('snoozed_until', 32);
    t.string('expires_at', 32); t.string('turn_expires_at', 32); t.string('final_expires_at', 32);
    t.text('status_note'); ts(t); t.string('updated_at', 32);
  });
  await make('adjustment_confirmations', (t) => {
    t.increments('id'); t.string('proposal_id', 64).notNullable().index(); t.string('user_id', 64).notNullable();
    t.string('decision', 16).notNullable(); t.text('reason'); t.string('confirmed_at', 32).notNullable();
  });
  await make('ac_commands', (t) => {
    t.string('id', 64).primary(); t.string('proposal_id', 64).index(); t.string('ac_device_id', 64).notNullable();
    t.text('command_payload'); t.string('status', 24).notNullable(); t.string('requested_by', 64);
    t.string('sent_at', 32); t.string('executed_at', 32); t.text('error_message');
  });
  await make('push_subscriptions', (t) => {
    t.increments('id'); t.string('user_id', 64).notNullable().index(); t.string('endpoint', 500).notNullable().unique();
    t.text('subscription_data').notNullable(); t.string('browser_info', 255); ts(t); t.string('updated_at', 32);
  });
  await make('notifications', (t) => {
    t.increments('id'); t.string('proposal_id', 64); t.string('user_id', 64).notNullable().index();
    t.string('channel', 16).notNullable(); t.string('status', 16).notNullable(); t.integer('retry_count').defaultTo(0);
    t.string('kind', 16).defaultTo('proposal'); t.string('title', 191); t.text('body'); t.string('read_at', 32); ts(t);
  });
  await make('weather_readings', (t) => {
    t.increments('id'); t.string('office_id', 64).notNullable().index(); t.string('source', 64);
    t.double('outdoor_temperature'); t.double('outdoor_humidity'); t.string('weather_condition', 64);
    t.double('forecast_temp_max'); t.string('forecast_at', 32); t.string('fetched_at', 32).notNullable();
  });
  await make('ai_models', (t) => {
    t.increments('id'); t.string('name', 64).notNullable(); t.string('version', 32).notNullable();
    t.string('status', 16).notNullable().defaultTo('draft'); // draft|approved|active|retired
    t.string('approved_by', 64); t.string('approved_at', 32); t.text('metrics'); ts(t);
  });
  await make('adjustment_evaluations', (t) => {
    t.increments('id'); t.string('proposal_id', 64).notNullable().index(); t.string('zone_id', 64);
    t.text('before_json'); t.text('after_json'); t.boolean('improved'); t.double('comfort_delta');
    t.text('verdict'); ts(t);
  });
  await make('audit_logs', (t) => {
    t.bigIncrements('id'); t.string('user_id', 64); t.string('action', 64).notNullable();
    t.string('object_type', 32); t.string('object_id', 64); t.text('details'); ts(t);
    t.index(['object_type', 'object_id']);
  });
  await runVersioned(db);
}

// Schema changes to existing tables. Each step runs once, in order, and is recorded in
// schema_migrations; steps are idempotent (hasColumn) so a half-applied step can be re-run.
const addColumns = async (db, table, cols) => {
  for (const [name, fn] of cols) {
    if (!(await db.schema.hasColumn(table, name))) await db.schema.alterTable(table, (t) => fn(t, name));
  }
};
const dbl = (t, n) => t.double(n);
const int = (t, n) => t.integer(n);
const str = (len) => (t, n) => t.string(n, len);

const VERSIONED = [
  {
    id: '20261217_01_firmware_metrics',
    // se/va/co payload of DeviceIOT: dust, people counter, output state, LAN address.
    up: async (db) => {
      await addColumns(db, 'sensor_readings', [['service_type', int], ['aqi', dbl], ['pm1', dbl], ['pm25', dbl], ['pm10', dbl],
        ['distance_mm', int], ['people_count', int], ['output_state', int]]);
      await addColumns(db, 'sensors', [['service_type', int], ['last_ip', str(64)], ['last_output_state', int]]);
    },
  },
  {
    id: '20261217_02_ir_ac_bridge',
    // IR air conditioners driven by a DeviceIOT ESP32 (com 16) and command retries.
    up: async (db) => {
      await addColumns(db, 'ac_devices', [['ir_protocol', str(32)], ['ir_model', int], ['bridge_client_id', str(64)],
        ['command_topic', str(191)], ['command_password', str(128)], ['default_mode', str(8)], ['default_fan', str(8)]]);
      await addColumns(db, 'ac_commands', [['attempts', (t, n) => t.integer(n).notNullable().defaultTo(0)],
        ['wire_seq', (t, n) => t.bigInteger(n)], ['acked_at', str(32)]]);
    },
  },
];

async function runVersioned(db) {
  if (!(await db.schema.hasTable('schema_migrations'))) {
    await db.schema.createTable('schema_migrations', (t) => { t.string('id', 64).primary(); t.string('applied_at', 32).notNullable(); });
  }
  const done = new Set((await db('schema_migrations').select('id')).map((r) => r.id));
  for (const m of VERSIONED) {
    if (done.has(m.id)) continue;
    await m.up(db);
    await db('schema_migrations').insert({ id: m.id, applied_at: new Date().toISOString() });
  }
}

module.exports = { migrate };

if (require.main === module) {
  const db = createDb();
  migrate(db).then(() => { console.log('migrated'); return db.destroy(); })
    .catch((e) => { console.error(e); process.exit(1); });
}
