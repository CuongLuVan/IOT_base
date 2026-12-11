'use strict';
// Demo data. Passwords are random and printed once; nothing secret is stored in the repo.
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { createDb } = require('./db');
const { migrate } = require('./migrate');
const { nowIso } = require('./lib/time');

async function seed(db, { print = true } = {}) {
  await migrate(db);
  const now = nowIso();
  const pw = () => crypto.randomBytes(9).toString('base64url');
  const creds = [];
  const mkUser = async (id, role, zone_id, name, can_audit = false) => {
    if (await db('users').where({ username: id }).first()) return;
    const password = pw();
    await db('users').insert({ id, username: id, display_name: name, password_hash: await bcrypt.hash(password, 10), role, zone_id, can_audit, is_active: true, created_at: now });
    creds.push({ username: id, password, role });
  };
  if (!(await db('offices').where({ id: 'hq' }).first())) {
    await db('offices').insert({ id: 'hq', name: 'Văn phòng chính', timezone: 'Asia/Ho_Chi_Minh', latitude: 21.0285, longitude: 105.8542, created_at: now });
    const z = (id, name, headcount, meeting = false) => ({ id, office_id: 'hq', name, headcount, is_meeting_room: meeting, min_setpoint: 24, max_setpoint: 28, target_humidity: 55, min_adjustment_interval: 1800, timezone: 'Asia/Ho_Chi_Minh', created_at: now });
    await db('zones').insert([z('office_a', 'Office A', 25), z('office_b', 'Office B', 15), z('meeting_room', 'Meeting Room', 0, true)]);
    // device_id must equal the broker clientId (cert CN); register those in the broker separately.
    await db('sensors').insert([
      { id: 'sensor_a1', zone_id: 'office_a', device_id: 'sp001data1', location_label: 'Cửa sổ', weight: 1, status: 'unknown' },
      { id: 'sensor_a2', zone_id: 'office_a', device_id: 'sp002data2', location_label: 'Giữa phòng', weight: 1, status: 'unknown' },
      { id: 'sensor_b1', zone_id: 'office_b', device_id: 'sp003data3', location_label: 'Giữa phòng', weight: 1, status: 'unknown' },
      { id: 'sensor_m1', zone_id: 'meeting_room', device_id: 'sp004data4', location_label: 'Bàn họp', weight: 1, status: 'unknown' },
    ]);
    await db('ac_devices').insert([
      { id: 'ac_a', zone_id: 'office_a', device_id: 'ac_office_a', integration_type: 'mqtt', supports_feedback: true, current_setpoint: 27, status: 'unknown' },
      { id: 'ac_b', zone_id: 'office_b', device_id: 'ac_office_b', integration_type: 'ir', supports_feedback: false, current_setpoint: 27, status: 'unknown' },
      { id: 'ac_m', zone_id: 'meeting_room', device_id: 'ac_meeting', integration_type: 'mqtt', supports_feedback: true, current_setpoint: 26, status: 'unknown' },
    ]);
  }
  await mkUser('admin', 'admin', null, 'Quản trị viên', true);
  await mkUser('operator_a', 'ac_operator', 'office_a', 'Operator Office A');
  await mkUser('operator_b', 'ac_operator', 'office_b', 'Operator Office B');
  await mkUser('operator_m', 'ac_operator', 'meeting_room', 'Operator Meeting');
  for (let i = 1; i <= 8; i++) await mkUser(`emp_a${i}`, 'employee', 'office_a', `Nhân viên A${i}`);
  for (let i = 1; i <= 4; i++) await mkUser(`emp_b${i}`, 'employee', 'office_b', `Nhân viên B${i}`);
  const ops = [['office_a', 'operator_a'], ['office_b', 'operator_b'], ['meeting_room', 'operator_m']];
  for (const [zone_id, user_id] of ops) {
    const u = await db('users').where({ username: user_id }).first();
    if (u && !(await db('zone_operators').where({ zone_id, user_id: u.id }).first())) await db('zone_operators').insert({ zone_id, user_id: u.id, priority: 1, is_active: true });
  }
  if (print && creds.length) {
    console.log('Demo accounts created (save these passwords now, they are not stored in clear text):');
    for (const c of creds) console.log(`  ${c.role.padEnd(11)} ${c.username.padEnd(12)} ${c.password}`);
  }
  return creds;
}
module.exports = { seed };

if (require.main === module) {
  const db = createDb();
  seed(db).then(() => db.destroy()).catch((e) => { console.error(e); process.exit(1); });
}
