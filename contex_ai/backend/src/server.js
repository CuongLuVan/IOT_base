'use strict';
const http = require('http');
const { Server: IoServer } = require('socket.io');
const config = require('./config');
const { createDb } = require('./db');
const { migrate } = require('./migrate');
const { createContext } = require('./context');
const { createApp } = require('./app');
const { createMqtt } = require('./mqtt/client');
const { startScheduler } = require('./jobs/scheduler');
const { verify } = require('./middleware/auth');

async function main() {
  if (!config.jwtSecret || config.jwtSecret.length < 32) {
    console.error('JWT_SECRET must be set (at least 32 characters) in .env');
    process.exit(1);
  }
  const db = createDb();
  await migrate(db);
  const ctx = createContext({ db });
  const app = createApp(ctx);
  const server = http.createServer(app);

  // Socket.IO: live updates for people who have the site open (push covers the rest).
  const io = new IoServer(server, { cors: config.corsOrigin ? { origin: config.corsOrigin } : undefined });
  io.use(async (socket, next) => {
    try {
      const d = verify(String(socket.handshake.auth && socket.handshake.auth.token));
      const user = await db('users').where({ id: d.sub, is_active: true }).first();
      if (!user) return next(new Error('unauthorized'));
      socket.data.user = user; next();
    } catch (_) { next(new Error('unauthorized')); }
  });
  io.on('connection', (socket) => {
    const u = socket.data.user;
    socket.join(`user:${u.id}`);
    if (u.zone_id) socket.join(`zone:${u.zone_id}`);
  });
  ctx.io = io;
  // aggregated events only; no identities
  ctx.bus.on('reading', (e) => io.to(`zone:${e.zone_id}`).emit('zone_update', { zone_id: e.zone_id }));
  ctx.bus.on('feedback', (e) => io.to(`zone:${e.zone_id}`).emit('zone_update', { zone_id: e.zone_id }));
  ctx.bus.on('proposal', (e) => io.to(`zone:${e.zone_id}`).emit('proposal_update', { id: e.id, status: e.status, zone_id: e.zone_id }));
  ctx.bus.on('sensor_status', (e) => io.to(`zone:${e.zone_id}`).emit('zone_update', { zone_id: e.zone_id }));

  if (config.mqtt.enabled) {
    ctx.mqtt = createMqtt(ctx);
    ctx.mqtt.start();
  }
  const sched = config.scheduler.enabled ? startScheduler(ctx) : null;

  server.listen(config.port, () => console.log(`climate backend listening on :${config.port}`));
  const stop = async () => {
    if (sched) sched.stop();
    if (ctx.mqtt) ctx.mqtt.stop();
    io.close(); server.close(); await db.destroy(); process.exit(0);
  };
  process.on('SIGINT', stop); process.on('SIGTERM', stop);
}
main().catch((e) => { console.error(e); process.exit(1); });
