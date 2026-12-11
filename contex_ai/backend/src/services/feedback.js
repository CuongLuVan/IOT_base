'use strict';
const config = require('../config');
const { nowMs, nowIso, toDbDate } = require('../lib/time');
const { uid } = require('../lib/ids');
const presence = require('./presence');
const { computeConsensus } = require('./voting');

const LABELS = {
  very_cold: ['cold', 2], cold: ['cold', 1], comfortable: ['comfortable', 0], hot: ['hot', 1], very_hot: ['hot', 2],
};
class HttpError extends Error { constructor(status, code, msg) { super(msg || code); this.status = status; this.code = code; } }

function parseFeeling(body) {
  let { feeling, intensity } = body || {};
  if (LABELS[feeling] && (feeling.startsWith('very_') || intensity === undefined)) [feeling, intensity] = LABELS[feeling];
  if (!['cold', 'comfortable', 'hot'].includes(feeling)) throw new HttpError(400, 'invalid_feeling', 'feeling không hợp lệ');
  intensity = feeling === 'comfortable' ? 0 : Number(intensity === undefined ? 1 : intensity);
  if (feeling !== 'comfortable' && ![1, 2].includes(intensity)) throw new HttpError(400, 'invalid_intensity', 'intensity phải là 1 hoặc 2');
  return { feeling, intensity };
}

// Which zone may this user vote in right now? Home zone, or a checked-in zone (meeting room).
async function resolveZone(db, user, requestedZone) {
  const zoneId = requestedZone || user.zone_id;
  if (!zoneId) throw new HttpError(400, 'zone_required', 'Chưa có khu vực');
  if (zoneId === user.zone_id) return zoneId;
  const p = await presence.activePresence(db, user.id);
  if (p && p.zone_id === zoneId) return zoneId;
  throw new HttpError(403, 'not_in_zone', 'Bạn chưa thuộc/check-in khu vực này');
}

async function submit(ctx, user, body, { supersedeId = null } = {}) {
  const { db } = ctx;
  const { feeling, intensity } = parseFeeling(body);
  const zoneId = await resolveZone(db, user, body.zone_id);
  const comment = body.comment === undefined || body.comment === null ? null : String(body.comment).slice(0, 1000);

  const last = await db('user_feedback').where({ user_id: user.id }).orderBy('created_at', 'desc').first();
  if (!supersedeId && last && nowMs() - Date.parse(last.created_at) < config.rateLimit.feedbackMinIntervalSec * 1000) {
    throw new HttpError(429, 'rate_limited', 'Bạn gửi phản ánh quá nhanh, vui lòng thử lại sau');
  }
  const cls = await ctx.ai.analyzeFeedback({ comment: comment || '', feeling, intensity, zone_id: zoneId, created_at: nowIso() });
  const id = uid('fb');
  const prev = await db('user_feedback').where({ user_id: user.id, zone_id: zoneId, status: 'active' });
  await db.transaction(async (trx) => {
    for (const p of prev) await trx('user_feedback').where({ id: p.id }).update({ status: 'superseded' });
    await trx('user_feedback').insert({
      id, user_id: user.id, zone_id: zoneId, feeling, intensity, comment,
      normalized_comment: cls.normalized_comment || comment, ai_classification: cls.classification, ai_confidence: cls.confidence,
      status: 'active', supersedes_id: supersedeId || (prev[0] && prev[0].id) || null, created_at: nowIso(),
    });
  });
  ctx.bus.emit('feedback', { zone_id: zoneId });
  return db('user_feedback').where({ id }).first();
}

async function update(ctx, user, id, body) {
  const old = await ctx.db('user_feedback').where({ id, user_id: user.id }).first();
  if (!old) throw new HttpError(404, 'not_found');
  if (old.status !== 'active') throw new HttpError(409, 'not_active', 'Phản ánh không còn hiệu lực');
  return submit(ctx, user, { ...body, zone_id: old.zone_id }, { supersedeId: old.id });
}

async function withdraw(ctx, user, id) {
  const n = await ctx.db('user_feedback').where({ id, user_id: user.id, status: 'active' }).update({ status: 'withdrawn', withdrawn_at: nowIso() });
  if (!n) throw new HttpError(404, 'not_found');
  return true;
}

// One vote per user: latest active, not withdrawn.
async function activeVotes(db, zoneId, since) {
  const rows = await db('user_feedback').where({ zone_id: zoneId, status: 'active' }).andWhere('created_at', '>=', since).orderBy('created_at', 'desc');
  const seen = new Set();
  return rows.filter((r) => (seen.has(r.user_id) ? false : (seen.add(r.user_id), true)));
}

async function zoneConsensus(db, zoneId, settings, now = nowMs()) {
  const votes = await activeVotes(db, zoneId, toDbDate(now - settings.feedback_window_min * 60000));
  let headcount = settings.zone.headcount;
  if (settings.zone.is_meeting_room) headcount = await presence.presentCount(db, zoneId, now);
  return computeConsensus(votes, {
    now, windowMin: settings.feedback_window_min, headcount,
    minParticipants: settings.min_participants, minParticipationRatio: settings.min_participation_ratio,
    consensusThreshold: settings.consensus_threshold,
  });
}

module.exports = { submit, update, withdraw, activeVotes, zoneConsensus, parseFeeling, HttpError };
