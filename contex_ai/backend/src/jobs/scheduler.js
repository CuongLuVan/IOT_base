'use strict';
const config = require('../config');
const { checkSensorLiveness } = require('../services/ingest');
const { analyzeAll } = require('../services/analysis');
const { evaluatePending } = require('../services/evaluation');
const weather = require('../services/weather');

function startScheduler(ctx) {
  const timers = [];
  const guard = (name, fn) => {
    let running = false;
    return async () => {
      if (running) return; running = true;
      try { await fn(); } catch (e) { ctx.log.error(`job ${name}: ${e.stack || e.message}`); } finally { running = false; }
    };
  };
  const every = (sec, name, fn) => timers.push(setInterval(guard(name, fn), sec * 1000));
  const s = config.scheduler;
  every(s.staleCheckEverySec, 'liveness', () => checkSensorLiveness(ctx));
  every(s.proposalCheckEverySec, 'proposal-tick', async () => { await ctx.proposals.tick(); await evaluatePending(ctx); });
  every(s.analysisEverySec, 'analysis', () => analyzeAll(ctx));
  every(config.weather.refreshMinutes * 60, 'weather', () => weather.refreshAll(ctx));
  if (config.weather.enabled) guard('weather', () => weather.refreshAll(ctx))();
  timers.forEach((t) => t.unref && t.unref());
  return { stop: () => timers.forEach(clearInterval) };
}
module.exports = { startScheduler };
