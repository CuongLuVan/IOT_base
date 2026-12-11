'use strict';
const { nowMs, toDbDate } = require('../lib/time');

async function checkIn(db, userId, zoneId, minutes = 120) {
  const now = nowMs();
  await db('user_zone_presence').where({ user_id: userId }).del();
  await db('user_zone_presence').insert({ user_id: userId, zone_id: zoneId, checked_in_at: toDbDate(now), expires_at: toDbDate(now + minutes * 60000) });
}
async function checkOut(db, userId) { await db('user_zone_presence').where({ user_id: userId }).del(); }
async function activePresence(db, userId, now = nowMs()) {
  return db('user_zone_presence').where({ user_id: userId }).andWhere('expires_at', '>', toDbDate(now)).first();
}
// Participants currently checked in (meeting room headcount).
async function presentCount(db, zoneId, now = nowMs()) {
  const r = await db('user_zone_presence').where({ zone_id: zoneId }).andWhere('expires_at', '>', toDbDate(now)).count({ c: '*' }).first();
  return Number(r.c);
}
module.exports = { checkIn, checkOut, activePresence, presentCount };
