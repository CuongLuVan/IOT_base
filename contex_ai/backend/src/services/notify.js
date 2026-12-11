'use strict';
const webpush = require('web-push');
const config = require('../config');
const { nowIso } = require('../lib/time');

function createNotifier(ctx) {
  const pushEnabled = Boolean(config.push.publicKey && config.push.privateKey);
  if (pushEnabled) webpush.setVapidDetails(config.push.subject, config.push.publicKey, config.push.privateKey);
  const sender = ctx.pushSender || ((sub, payload) => webpush.sendNotification(sub, payload, { TTL: 300 }));

  async function pushTo(userId, notif) {
    if (!pushEnabled && !ctx.pushSender) return { sent: 0, failed: 0 };
    const subs = await ctx.db('push_subscriptions').where({ user_id: userId });
    let sent = 0; let failed = 0;
    for (const s of subs) {
      let ok = false;
      for (let attempt = 0; attempt < 3 && !ok; attempt++) { // limited retry
        try {
          await sender(JSON.parse(s.subscription_data), JSON.stringify(notif));
          ok = true;
        } catch (e) {
          if (e && (e.statusCode === 404 || e.statusCode === 410)) { // expired/revoked subscription
            await ctx.db('push_subscriptions').where({ id: s.id }).del();
            break;
          }
          await new Promise((r) => setTimeout(r, ctx.pushRetryDelayMs ?? 300 * (attempt + 1)));
        }
      }
      ok ? sent++ : failed++;
    }
    return { sent, failed };
  }

  // One row per (proposal,user,kind='proposal'): no repeated notifications for the same proposal.
  async function toUser(userId, { proposalId = null, kind = 'proposal', title, body, data = {} }) {
    if (proposalId && kind === 'proposal') {
      const dup = await ctx.db('notifications').where({ proposal_id: proposalId, user_id: userId, kind }).first();
      if (dup) return { skipped: true };
    }
    const [id] = await ctx.db('notifications').insert({
      proposal_id: proposalId, user_id: userId, channel: 'socket', status: 'sent', kind, title, body, created_at: nowIso(),
    });
    const notif = { id, title, body, kind, proposal_id: proposalId, data, url: proposalId ? `/?proposal=${proposalId}` : '/' };
    if (ctx.io) ctx.io.to(`user:${userId}`).emit('notification', notif);
    const r = await pushTo(userId, notif);
    if (r.failed && !r.sent) {
      await ctx.db('notifications').insert({ proposal_id: proposalId, user_id: userId, channel: 'webpush', status: 'failed', kind: 'info', title, body, retry_count: 3, created_at: nowIso() });
    }
    return { id, ...r };
  }

  async function toAdmins(args) {
    const admins = await ctx.db('users').where({ role: 'admin', is_active: true });
    for (const a of admins) await toUser(a.id, { ...args, kind: 'admin' });
  }

  function proposalCopy(p, zone, roomTemp) {
    const dir = p.recommended_setpoint < p.current_setpoint ? 'nóng' : 'lạnh';
    return {
      title: dir === 'nóng' ? `${zone.name} đang hơi nóng rồi! 🌡️` : `${zone.name} đang hơi lạnh rồi! ❄️`,
      body: `Hiện tại nhiệt độ khoảng ${roomTemp === null || roomTemp === undefined ? '—' : Math.round(roomTemp)}°C và nhiều đồng nghiệp cảm thấy ${dir}.\n\n` +
        `AI đề xuất chỉnh điều hòa ${p.recommended_setpoint < p.current_setpoint ? 'xuống' : 'lên'} ${p.recommended_setpoint}°C để mọi người dễ chịu hơn.\n\nBạn có thể xác nhận giúp mình không?`,
      actions: [
        { action: 'accept', title: `Đồng ý, điều chỉnh ${p.recommended_setpoint < p.current_setpoint ? 'xuống' : 'lên'} ${p.recommended_setpoint}°C` },
        { action: 'reject', title: 'Từ chối' }, { action: 'snooze', title: 'Để sau' },
      ],
    };
  }
  return { toUser, toAdmins, proposalCopy, pushEnabled };
}
module.exports = { createNotifier };
