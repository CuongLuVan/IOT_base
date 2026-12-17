'use strict';
const https = require('https');
const { ServiceError, isRetryableStatus } = require('./errors.js');

/**
 * JSON client for another service over HTTPS + mTLS, with retries.
 *
 * Every mutating call carries an Idempotency-Key that stays the same across
 * retries, so a request whose answer was lost (timeout, reset) is replayed by
 * the server instead of executed twice. Retries: network errors and
 * 408/425/429/5xx, exponential backoff with jitter. Other 4xx are final.
 *
 *   transport (tests): async ({method, url, headers, body}) => {status, body}
 */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function httpsTransport({ tls, timeoutMs, servername }) {
  const agent = new https.Agent({
    ca: tls.ca, cert: tls.cert, key: tls.key, rejectUnauthorized: true, keepAlive: true, minVersion: 'TLSv1.2', servername,
  });
  return ({ method, url, headers, body }) => new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const req = https.request(url, {
      method, agent, timeout: timeoutMs,
      headers: Object.assign({ Accept: 'application/json' }, payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}, headers),
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let parsed = {};
        try { parsed = text ? JSON.parse(text) : {}; } catch (_) { parsed = { error: { code: 'invalid_response', message: text.slice(0, 200) } }; }
        resolve({ status: res.statusCode, body: parsed });
      });
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(Object.assign(new Error('Request timed out after ' + timeoutMs + ' ms'), { code: 'ETIMEDOUT' })));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function createServiceClient({
  name, baseUrl, tls, transport, timeoutMs = 10000, retries = 4, backoffMs = 250, maxBackoffMs = 5000,
  sleepFn = sleep, random = Math.random, log = console,
}) {
  if (!baseUrl) throw new Error((name || 'service') + ' URL is not configured.');
  if (!transport && !/^https:\/\//i.test(baseUrl)) throw new Error((name || 'service') + ' URL must use https://');
  const send = transport || httpsTransport({ tls, timeoutMs });
  const root = baseUrl.replace(/\/+$/, '');

  async function request(method, path, body, { idempotencyKey = null, retry = true } = {}) {
    const headers = idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {};
    const attempts = retry ? retries + 1 : 1;
    let lastError = null;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      let response;
      try {
        response = await send({ method, url: root + path, headers, body });
      } catch (error) {
        lastError = new ServiceError(0, 'unreachable', (name || 'service') + ' unreachable: ' + error.message, { retryable: true });
      }
      if (response) {
        if (response.status >= 200 && response.status < 300) return response.body;
        const e = (response.body && response.body.error) || {};
        lastError = new ServiceError(response.status, e.code || 'http_' + response.status, e.message || 'HTTP ' + response.status, { details: e.details });
        if (!isRetryableStatus(response.status)) throw lastError;
      }
      if (attempt < attempts) {
        const delay = Math.min(maxBackoffMs, backoffMs * 2 ** (attempt - 1)) * (0.5 + random() / 2);
        if (log.warn) log.warn('[' + (name || 'service') + '] ' + method + ' ' + path + ' attempt ' + attempt + ' failed (' + lastError.message + '); retry in ' + Math.round(delay) + ' ms');
        await sleepFn(delay);
      }
    }
    throw lastError;
  }

  return {
    request,
    get: (path, opts) => request('GET', path, undefined, opts),
    post: (path, body, opts) => request('POST', path, body, opts),
    put: (path, body, opts) => request('PUT', path, body, opts),
  };
}

module.exports = { createServiceClient, httpsTransport };
