'use strict';
const config = require('../config');
const rules = require('./ruleEngine');

// Only the Node backend talks to the AI service (info.md §14/§15). Failure => rules fallback.
async function call(path, body, fetchImpl = globalThis.fetch) {
  if (!config.ai.url) return null;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), config.ai.timeoutMs);
  try {
    const res = await fetchImpl(config.ai.url.replace(/\/$/, '') + path, {
      method: 'POST', signal: ctrl.signal,
      headers: { 'Content-Type': 'application/json', 'X-Internal-Token': config.ai.token },
      body: JSON.stringify(body),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch (_) { return null; } finally { clearTimeout(timer); }
}

const ai = {
  async health() {
    if (!config.ai.url) return { ok: false, reason: 'not_configured' };
    try {
      const r = await globalThis.fetch(config.ai.url.replace(/\/$/, '') + '/health', { signal: AbortSignal.timeout(config.ai.timeoutMs) });
      return { ok: r.ok };
    } catch (e) { return { ok: false, reason: 'unreachable' }; }
  },
  async analyzeFeedback(input) {
    const r = await call('/analyze-feedback', input);
    return r ? { ...r, source: 'ai' } : rules.classifyFeedback({ comment: input.comment, feeling: input.feeling, intensity: input.intensity });
  },
  async predict(input) {
    const r = await call('/predict-temperature', input);
    if (r && Number.isFinite(Number(r.recommended_setpoint))) return { ...r, source: 'ai' };
    return rules.recommend(input);
  },
  async evaluate(input) {
    const r = await call('/evaluate-adjustment', input);
    return r ? { ...r, source: 'ai' } : rules.evaluate(input);
  },
};
module.exports = ai;
