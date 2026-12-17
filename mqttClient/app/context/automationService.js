const knex = require('../../config/knex.js');
const contextService = require('./contextService.js');
const { AutomationEngine, validateDefinition, devicesOf, ValidationError } = require('./automationEngine.js');

/**
 * Scene / Automation nhiều thiết bị (automationEngine.js), lưu MySQL cùng database
 * với web_manager:
 *   mqtt_automation      định nghĩa (JSON), chủ sở hữu = khóa tài khoản "customer_<id>"
 *   mqtt_automation_run  lịch sử thực thi: trigger, người bấm, từng bước, kết quả
 * Thiết bị dùng được = thiết bị của tài khoản (mqtt_microservice.mqtt_user) cộng
 * thiết bị được chia sẻ với quyền control trở lên (bảng device_access của web_manager).
 * Kết nối broker, polling {"com":2} và mật khẩu "pa" dùng chung với contextService.
 */
const TABLE = 'mqtt_automation';
const RUN_TABLE = 'mqtt_automation_run';
const DEVICE_TABLE = 'mqtt_microservice';
const ACCESS_TABLE = 'device_access';
const CONTROL_ROLES = ['owner', 'manager', 'control'];
const HISTORY_KEEP_DAYS = 90;

const engine = new AutomationEngine({
  send: (deviceId, command) => contextService.sendCommand(deviceId, command),
  onRunFinished: (record) => saveRun(record).catch((e) => console.warn('[Automation] Cannot save run: ' + e.message)),
  timeZone: process.env.AUTOMATION_TZ || 'Asia/Ho_Chi_Minh',
  log: (level, message) => (level === 'warn' ? console.warn : console.log)('[Automation] ' + message),
});
let loaded = false;
let hasAccessTable = null;

async function ensureTables() {
  if (!(await knex.schema.hasTable(TABLE))) {
    await knex.schema.createTable(TABLE, (t) => {
      t.increments('mqtt_automation_id').primary().unsigned();
      t.string('mqtt_user', 40).notNullable().index();
      t.string('name', 100).notNullable();
      t.string('kind', 16).notNullable().defaultTo('automation');
      t.tinyint('enabled').notNullable().defaultTo(1);
      t.text('definition').notNullable();
      t.datetime('created_at').nullable();
      t.datetime('updated_at').nullable();
      t.integer('id_created').nullable();
      t.integer('id_updated').nullable();
      t.integer('deleteflag').notNullable().defaultTo(0);
    });
  }
  if (!(await knex.schema.hasTable(RUN_TABLE))) {
    await knex.schema.createTable(RUN_TABLE, (t) => {
      t.bigIncrements('mqtt_automation_run_id').primary().unsigned();
      t.integer('mqtt_automation_id').notNullable().index();
      t.string('mqtt_user', 40).notNullable().index();
      t.string('trigger_type', 16).notNullable();
      t.integer('triggered_by').nullable();
      t.datetime('started_at').notNullable();
      t.datetime('finished_at').nullable();
      t.string('outcome', 16).notNullable();
      t.string('note', 255).nullable();
      t.text('steps').nullable();
      t.index(['mqtt_automation_id', 'started_at']);
    });
  }
}

function toAutomation(row) {
  const def = JSON.parse(row.definition);
  return Object.assign({}, def, {
    id: row.mqtt_automation_id, owner: row.mqtt_user, name: row.name, kind: row.kind,
    enabled: row.enabled === 1 || row.enabled === true,
  });
}

async function saveRun(record) {
  await knex(RUN_TABLE).insert({
    mqtt_automation_id: record.automationId,
    mqtt_user: record.owner,
    trigger_type: record.trigger,
    triggered_by: record.by,
    started_at: new Date(record.startedAt),
    finished_at: record.finishedAt ? new Date(record.finishedAt) : null,
    outcome: record.outcome,
    note: record.note ? String(record.note).slice(0, 255) : null,
    steps: JSON.stringify(record.steps),
  });
}

// Devices the account may control: its own plus shares with role control or above.
async function controllableDevices(owner) {
  const own = await knex(DEVICE_TABLE).select('mqtt_microservice_id').where({ mqtt_user: owner, deleteflag: 0 });
  const ids = new Set(own.map((r) => r.mqtt_microservice_id));
  if (hasAccessTable === null) hasAccessTable = await knex.schema.hasTable(ACCESS_TABLE);
  if (hasAccessTable) {
    const shared = await knex(ACCESS_TABLE).select('mqtt_microservice_id')
      .where({ account_key: owner, status: 'active' }).whereIn('role', CONTROL_ROLES);
    shared.forEach((r) => ids.add(r.mqtt_microservice_id));
  }
  return ids;
}

function describe(a) {
  return Object.assign({}, a, { runtime: engine.status(a.id) });
}

function list(owner) {
  const out = [];
  engine.automations.forEach((a) => { if (a.owner === owner) out.push(describe(a)); });
  return out.sort((x, y) => x.id - y.id);
}

function wrapValidation(error) {
  if (error instanceof ValidationError) return contextService.badRequest(error.message);
  return error;
}

async function save(owner, userId, body) {
  if (!loaded) throw contextService.badRequest('Automation chưa nạp xong từ SQL.', 503);
  let def;
  try {
    def = validateDefinition(body, await controllableDevices(owner));
  } catch (e) {
    throw wrapValidation(e);
  }
  const row = { name: def.name, kind: def.kind, enabled: def.enabled ? 1 : 0, definition: JSON.stringify(def) };
  const now = knex.fn.now();
  let id = Number(body.mqtt_automation_id) || 0;
  if (id) {
    const n = await knex(TABLE).where({ mqtt_automation_id: id, mqtt_user: owner, deleteflag: 0 })
      .update(Object.assign({}, row, { updated_at: now, id_updated: userId }));
    if (!n) throw contextService.badRequest('Không tìm thấy automation ' + id + '.', 404);
  } else {
    const inserted = await knex(TABLE).insert(Object.assign({}, row, {
      mqtt_user: owner, created_at: now, updated_at: now, id_created: userId, id_updated: userId, deleteflag: 0,
    }));
    id = inserted[0];
  }
  const saved = await knex(TABLE).where({ mqtt_automation_id: id }).first();
  engine.upsert(toAutomation(saved));
  await contextService.refreshWatch();
  return describe(engine.automations.get(id));
}

async function remove(owner, id) {
  const n = await knex(TABLE).where({ mqtt_automation_id: Number(id) || 0, mqtt_user: owner, deleteflag: 0 })
    .update({ deleteflag: 1, updated_at: knex.fn.now() });
  if (!n) throw contextService.badRequest('Không tìm thấy automation ' + id + '.', 404);
  engine.remove(Number(id));
}

// One-touch: a scene, or "run now" for an automation. Devices are re-checked:
// a share revoked after saving must not keep working.
async function run(owner, userId, id) {
  const a = engine.automations.get(Number(id));
  if (!a || a.owner !== owner) throw contextService.badRequest('Không tìm thấy automation ' + id + '.', 404);
  const allowed = await controllableDevices(owner);
  const missing = [...devicesOf(a)].filter((d) => !allowed.has(d));
  if (missing.length) throw contextService.badRequest('Không còn quyền điều khiển thiết bị ' + missing.join(', ') + '.', 403);
  try {
    return { runId: engine.run(a.id, { by: userId }) };
  } catch (e) {
    throw wrapValidation(e);
  }
}

async function history(owner, id, limit) {
  const q = knex(RUN_TABLE).where({ mqtt_user: owner }).orderBy('mqtt_automation_run_id', 'desc')
    .limit(Math.min(Math.max(Number(limit) || 50, 1), 500));
  if (id) q.andWhere({ mqtt_automation_id: Number(id) });
  return (await q).map((r) => Object.assign({}, r, { steps: r.steps ? JSON.parse(r.steps) : [] }));
}

async function pruneHistory() {
  await knex(RUN_TABLE).where('started_at', '<', new Date(Date.now() - HISTORY_KEEP_DAYS * 86400000)).del();
}

async function start() {
  contextService.watchDevices(() => {
    const ids = new Set();
    engine.automations.forEach((a) => devicesOf(a).forEach((d) => ids.add(d)));
    return ids;
  });
  contextService.events.on('status', (deviceId, status) => engine.handleStatus(deviceId, status));
  contextService.events.on('rejected', (deviceId, reason) => engine.handleRejected(deviceId, reason));
  contextService.events.on('manual', (deviceId) => engine.noteManual(deviceId));
  contextService.events.on('tick', () => engine.tick());
  const load = async () => {
    try {
      await ensureTables();
      const rows = await knex(TABLE).where({ deleteflag: 0 });
      engine.setAutomations(rows.map(toAutomation));
      loaded = true;
      console.log('[Automation] Loaded ' + rows.length + ' automation(s)');
      await contextService.refreshWatch().catch(() => {});
      setInterval(() => pruneHistory().catch(() => {}), 6 * 3600 * 1000);
    } catch (error) {
      console.warn('[Automation] Cannot load (' + error.message + '); retrying in 60 s');
      setTimeout(load, 60000);
    }
  };
  await load();
}

module.exports = { start, list, save, remove, run, history, engine, controllableDevices };
