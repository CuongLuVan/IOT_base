'use strict';
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const config = require('./config');
const { buildRouter } = require('./routes');
const { HttpError } = require('./middleware/auth');

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// /internal/ai/*: server-to-server only, shared secret (info.md §14). Browsers have no token.
function internalRouter(ctx) {
  const r = express.Router();
  r.use((req, _res, next) => {
    const tok = process.env.INTERNAL_API_TOKEN || '';
    const a = Buffer.from(tok); const b = Buffer.from(String(req.headers['x-internal-token'] || ''));
    if (!tok || a.length !== b.length || !crypto.timingSafeEqual(a, b)) return next(new HttpError(401, 'unauthorized'));
    next();
  });
  r.post('/ai/analyze', wrap(async (req, res) => res.json(await ctx.ai.analyzeFeedback(req.body))));
  r.post('/ai/predict', wrap(async (req, res) => res.json(await ctx.ai.predict(req.body))));
  r.post('/ai/evaluate', wrap(async (req, res) => res.json(await ctx.ai.evaluate(req.body))));
  return r;
}

function createApp(ctx) {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '100kb' }));
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'same-origin');
    if (config.corsOrigin) {
      res.setHeader('Access-Control-Allow-Origin', config.corsOrigin);
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
      res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
      if (req.method === 'OPTIONS') return res.sendStatus(204);
    }
    next();
  });
  app.get('/healthz', (_req, res) => res.json({ ok: true }));
  app.use('/api', buildRouter(ctx));
  app.use('/internal', internalRouter(ctx));
  app.use(express.static(path.join(__dirname, '..', 'public')));
  app.use((req, res) => res.status(404).json({ error: 'not_found' }));
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, _next) => {
    if (err instanceof SyntaxError && err.status === 400) return res.status(400).json({ error: 'invalid_json' });
    const status = err.status || 500;
    if (status >= 500) ctx.log.error(err.stack || err.message);
    res.status(status).json({ error: err.code || 'server_error', message: status >= 500 ? 'Lỗi máy chủ' : err.message });
  });
  return app;
}
module.exports = { createApp };
