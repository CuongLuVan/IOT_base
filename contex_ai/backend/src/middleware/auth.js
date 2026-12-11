'use strict';
const jwt = require('jsonwebtoken');
const config = require('../config');

class HttpError extends Error { constructor(status, code, msg) { super(msg || code); this.status = status; this.code = code; } }
const revoked = new Map(); // jti -> exp(ms)

function sign(user) {
  const jti = require('crypto').randomUUID();
  return jwt.sign({ sub: user.id, role: user.role, jti }, config.jwtSecret, { expiresIn: config.jwtExpiresIn });
}
function revoke(decoded) {
  revoked.set(decoded.jti, (decoded.exp || 0) * 1000);
  for (const [k, exp] of revoked) if (exp < Date.now()) revoked.delete(k);
}
function verify(token) {
  const d = jwt.verify(token, config.jwtSecret);
  if (revoked.has(d.jti)) throw new Error('revoked');
  return d;
}

function requireAuth(ctx) {
  return async (req, _res, next) => {
    try {
      const h = req.headers.authorization || '';
      const token = h.startsWith('Bearer ') ? h.slice(7) : null;
      if (!token) throw new HttpError(401, 'unauthenticated');
      let d; try { d = verify(token); } catch (_) { throw new HttpError(401, 'invalid_token'); }
      const user = await ctx.db('users').where({ id: d.sub, is_active: true }).first();
      if (!user) throw new HttpError(401, 'invalid_token');
      req.user = user; req.token = d; next();
    } catch (e) { next(e); }
  };
}
const requireRole = (...roles) => (req, _res, next) =>
  (roles.includes(req.user.role) ? next() : next(new HttpError(403, 'forbidden', 'Không đủ quyền')));

// zone visibility: admin all; operator their zones (+home); employee home zone or checked-in zone
async function canViewZone(ctx, user, zoneId) {
  if (user.role === 'admin' || user.zone_id === zoneId) return true;
  if (user.role === 'ac_operator' && await ctx.db('zone_operators').where({ zone_id: zoneId, user_id: user.id, is_active: true }).first()) return true;
  const p = await require('../services/presence').activePresence(ctx.db, user.id);
  return Boolean(p && p.zone_id === zoneId);
}
const needZone = (ctx, param = 'zoneId') => async (req, _res, next) => {
  try {
    const zoneId = req.params[param] || req.params.id;
    if (!(await canViewZone(ctx, req.user, zoneId))) throw new HttpError(403, 'forbidden', 'Không có quyền với khu vực này');
    const z = await ctx.db('zones').where({ id: zoneId }).first();
    if (!z) throw new HttpError(404, 'zone_not_found');
    req.zone = z; next();
  } catch (e) { next(e); }
};

module.exports = { HttpError, sign, verify, revoke, requireAuth, requireRole, canViewZone, needZone };
