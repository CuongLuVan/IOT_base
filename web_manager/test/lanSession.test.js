'use strict';
// Item 4/9: browser LAN session client against a JS model of LanSession.cpp
// (same messages / HMAC inputs). The real firmware is not compiled or run here.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const Lan = require('../public/js/lanSession.js');

const H = (key, msg) => crypto.createHmac('sha256', key).update(msg).digest();

test('sha256 / hmac match node:crypto', () => {
  for (const msg of ['', 'abc', 'x'.repeat(55), 'y'.repeat(64), 'Tiếng Việt ✓'.repeat(20)]) {
    assert.equal(Lan.hex(Lan.sha256(Lan.utf8(msg))), crypto.createHash('sha256').update(msg).digest('hex'));
    assert.equal(Lan.hex(Lan.hmac('mật khẩu', msg)), H('mật khẩu', msg).toString('hex'));
  }
  const longKey = 'k'.repeat(100);
  assert.equal(Lan.hex(Lan.hmac(longKey, 'm')), H(longKey, 'm').toString('hex'));
  const raw = crypto.randomBytes(32);
  assert.equal(Lan.hex(Lan.hmac(new Uint8Array(raw), 'm')), H(raw, 'm').toString('hex'));
});

function fakeDevice(password) {
  const challenges = new Set();
  const sessions = new Map();
  const log = [];
  return {
    log,
    sessions,
    async post(url, body) {
      const path = new URL(url).pathname;
      log.push(path);
      if (path === '/lan/hello') { const ch = crypto.randomBytes(16).toString('hex'); challenges.add(ch); return { status: 200, body: { ch, ttl: 30 } }; }
      if (path === '/lan/login') {
        if (!challenges.delete(body.ch)) return { status: 401, body: { error: 'unknown challenge' } };
        const sfx = body.ch + '|' + body.cn;
        if (H(password, 'login|' + sfx).toString('hex') !== body.pf) return { status: 401, body: { error: 'bad proof' } };
        const sid = crypto.randomBytes(8).toString('hex');
        sessions.set(sid, { key: H(password, 'session|' + sfx), seq: 0 });
        return { status: 200, body: { sid, idle: 600, max: 3600 } };
      }
      if (path === '/lan/s') {
        const s = sessions.get(body.sid);
        if (!s) return { status: 401, body: { error: 'unknown or expired session' } };
        if (H(s.key, body.sid + '|' + body.seq + '|' + body.data).toString('hex') !== body.mac) return { status: 401, body: { error: 'bad mac' } };
        if (body.seq <= s.seq) return { status: 409, body: { error: 'replayed seq' } };
        s.seq = body.seq;
        const cmd = JSON.parse(body.data);
        assert.equal(cmd.pa, undefined);                    // password never sent with session commands
        return { status: 200, body: { ip: '192.168.1.20', data: [{ rc: cmd.com, rs: 0, va: '1,2', co: '1,0,0,1' }] } };
      }
      if (path === '/lan/logout') { sessions.delete(body.sid); return { status: 200, body: { closed: true } }; }
      return { status: 404, body: { error: 'not found' } };
    },
  };
}

test('login once, signed commands, re-login after device reboot, logout', async () => {
  const dev = fakeDevice('pw123');
  const client = Lan.create({ ip: '192.168.1.20', password: 'pw123', post: dev.post });
  assert.equal((await client.send({ com: 1, value: 1 })).data[0].rc, 1);
  await client.send({ com: 2 });
  assert.deepEqual(dev.log, ['/lan/hello', '/lan/login', '/lan/s', '/lan/s']);
  dev.sessions.clear();                                    // reboot
  assert.equal((await client.send({ com: 2 })).data[0].rc, 2);
  assert.deepEqual(dev.log.slice(4), ['/lan/s', '/lan/hello', '/lan/login', '/lan/s']);
  await client.logout();
  assert.equal(dev.sessions.size, 0);
});

test('wrong password -> 403; old firmware -> 404', async () => {
  const dev = fakeDevice('right');
  await assert.rejects(Lan.create({ ip: '10.0.0.2', password: 'wrong', post: dev.post }).send({ com: 2 }), (e) => e.status === 403);
  const old = { post: async () => ({ status: 404, body: {} }) };
  await assert.rejects(Lan.create({ ip: '10.0.0.2', password: 'x', post: old.post }).send({ com: 2 }), (e) => e.status === 404);
});
