'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const mesh = require('..');

const silent = { warn() {}, info() {}, error() {}, log() {} };
let hasOpenssl = true;
try { execFileSync('openssl', ['version'], { stdio: 'ignore' }); } catch (_) { hasOpenssl = false; }

const routes = [
  { method: 'GET', path: '/v1/items/:id', scope: 'items:read', handler: ({ params, identity }) => ({ id: params.id, identity }) },
  { method: 'PUT', path: '/v1/items/:id', scope: 'items:write', idempotent: 'required', handler: ({ params, idempotencyKey }) => ({ id: params.id, idempotencyKey }) },
];

test('router: identity required, scopes enforced per service, idempotency key validated', async () => {
  const router = mesh.createRouter({ routes, policy: { web_manager: ['items:read', 'items:write'], ai_server: ['items:read'] }, log: silent });
  assert.equal((await router.dispatch({ method: 'GET', url: '/v1/items/a', identity: null })).status, 401);
  assert.equal((await router.dispatch({ method: 'GET', url: '/v1/items/a', identity: 'unknown' })).status, 403);
  assert.equal((await router.dispatch({ method: 'PUT', url: '/v1/items/a', identity: 'ai_server', headers: { 'idempotency-key': 'abcdefgh' } })).status, 403);
  assert.equal((await router.dispatch({ method: 'PUT', url: '/v1/items/a', identity: 'web_manager' })).status, 400);
  assert.equal((await router.dispatch({ method: 'PUT', url: '/v1/items/a', identity: 'web_manager', headers: { 'idempotency-key': 'bad key!' } })).status, 400);
  const ok = await router.dispatch({ method: 'GET', url: '/v1/items/a%2Fb', identity: 'ai_server' });
  assert.deepEqual(ok, { status: 200, body: { id: 'a/b', identity: 'ai_server' } });
  assert.equal((await router.dispatch({ method: 'DELETE', url: '/v1/items/a', identity: 'web_manager' })).status, 405);
  assert.throws(() => mesh.createRouter({ routes, policy: { x: ['items:*'] } }), /wildcards/);
});

test('idempotency store: replay, conflict, concurrent calls share one execution, failures are not kept', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'idem-')), 'store.json');
  const store = mesh.createIdempotencyStore({ file });
  let runs = 0;
  const work = async () => { runs++; await new Promise((r) => setTimeout(r, 10)); return { serial: 'S' + runs }; };
  const [a, b] = await Promise.all([store.run('k1-abcdef', { x: 1 }, work), store.run('k1-abcdef', { x: 1 }, work)]);
  assert.equal(runs, 1);
  assert.equal(a.serial, 'S1');
  assert.equal(b.serial, 'S1');
  const replay = await mesh.createIdempotencyStore({ file }).run('k1-abcdef', { x: 1 }, work); // survives a restart
  assert.equal(replay.serial, 'S1');
  assert.equal(replay.replayed, true);
  await assert.rejects(store.run('k1-abcdef', { x: 2 }, work), (e) => e.status === 409);
  await assert.rejects(store.run('k2-abcdef', {}, async () => { throw new Error('boom'); }), /boom/);
  assert.equal((await store.run('k2-abcdef', {}, work)).serial, 'S2');
});

test('client: retries network errors and 5xx with the same Idempotency-Key, never 4xx', async () => {
  const seen = [];
  let calls = 0;
  const flaky = async (req) => {
    seen.push(req.headers['Idempotency-Key']);
    calls++;
    if (calls === 1) throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    if (calls === 2) return { status: 503, body: { error: { code: 'unavailable' } } };
    return { status: 200, body: { ok: true } };
  };
  const client = mesh.createServiceClient({ name: 't', baseUrl: 'https://x', transport: flaky, sleepFn: async () => {}, log: silent });
  assert.deepEqual(await client.put('/v1/items/1', {}, { idempotencyKey: 'key-123456' }), { ok: true });
  assert.deepEqual(seen, ['key-123456', 'key-123456', 'key-123456']);

  let n = 0;
  const reject = mesh.createServiceClient({ name: 't', baseUrl: 'https://x', transport: async () => { n++; return { status: 409, body: { error: { code: 'fingerprint_conflict', message: 'no' } } }; }, sleepFn: async () => {}, log: silent });
  await assert.rejects(reject.put('/v1/items/1', {}), (e) => e.code === 'fingerprint_conflict' && e.retryable === false);
  assert.equal(n, 1);

  const down = mesh.createServiceClient({ name: 't', baseUrl: 'https://x', retries: 2, transport: async () => { throw new Error('ECONNREFUSED'); }, sleepFn: async () => {}, log: silent });
  await assert.rejects(down.get('/v1/items/1'), (e) => e.status === 0 && e.retryable === true);
  assert.throws(() => mesh.createServiceClient({ baseUrl: 'http://plain' }), /https/);
});

function makeServiceCa(dir) {
  const run = (args) => execFileSync('openssl', args, { stdio: ['ignore', 'pipe', 'pipe'] });
  const key = (name) => { const f = path.join(dir, name + '.key'); fs.writeFileSync(f, run(['genpkey', '-algorithm', 'EC', '-pkeyopt', 'ec_paramgen_curve:P-256'])); return f; };
  const caKey = key('ca');
  const caCrt = path.join(dir, 'ca.crt');
  run(['req', '-x509', '-new', '-key', caKey, '-subj', '/CN=service-ca', '-days', '2', '-out', caCrt]);
  const ext = path.join(dir, 'ext.cnf');
  fs.writeFileSync(ext, 'subjectAltName=DNS:localhost,IP:127.0.0.1\nextendedKeyUsage=serverAuth,clientAuth\n');
  const issue = (cn) => {
    const k = key(cn);
    const csr = path.join(dir, cn + '.csr');
    run(['req', '-new', '-key', k, '-subj', '/CN=' + cn, '-out', csr]);
    const crt = path.join(dir, cn + '.crt');
    run(['x509', '-req', '-in', csr, '-CA', caCrt, '-CAkey', caKey, '-set_serial', '0x' + Date.now().toString(16) + cn.length, '-days', '2', '-extfile', ext, '-out', crt]);
    return mesh.loadTls({ caFile: caCrt, certFile: crt, keyFile: k });
  };
  return { issue };
}

test('mTLS server: caller identity = certificate CN; no certificate, no connection', { skip: !hasOpenssl && 'openssl not installed' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-'));
  const ca = makeServiceCa(dir);
  const router = mesh.createRouter({ routes, policy: { web_manager: ['items:read'] }, log: silent });
  const server = mesh.createServiceServer({ tls: ca.issue('broker'), router, log: silent });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = 'https://127.0.0.1:' + server.address().port;
  try {
    const web = mesh.createServiceClient({ name: 'web', baseUrl, tls: ca.issue('web_manager'), retries: 0, log: silent });
    assert.deepEqual(await web.get('/v1/items/7'), { id: '7', identity: 'web_manager' });
    await assert.rejects(web.put('/v1/items/7', {}, { idempotencyKey: 'abcdefgh' }), (e) => e.status === 403);
    const other = mesh.createServiceClient({ name: 'ai', baseUrl, tls: ca.issue('ai_server'), retries: 0, log: silent });
    await assert.rejects(other.get('/v1/items/7'), (e) => e.status === 403);
    const anonymous = mesh.createServiceClient({ name: 'anon', baseUrl, tls: { ca: fs.readFileSync(path.join(dir, 'ca.crt')) }, retries: 0, log: silent });
    await assert.rejects(anonymous.get('/v1/items/7'), (e) => e.status === 0);
  } finally {
    server.close();
  }
});
