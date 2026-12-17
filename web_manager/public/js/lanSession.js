/*
 * LAN session client for DeviceIOT / DeviceIOT8266 (firmware docs/LanControl.md, LanSession.cpp).
 *   hello -> {ch}; login {ch, cn, pf = HMAC(pw, "login|ch|cn")} -> {sid}
 *   sk = HMAC(pw, "session|ch|cn"); command {sid, seq, data, mac = HMAC(sk, sid|seq|data)}
 * The device password never travels on the network after login. Pure JS SHA-256 /
 * HMAC because crypto.subtle only exists on HTTPS pages, and LAN control is
 * usually done from an http page. Works in the browser (window.LanSession) and
 * in Node (module.exports) for tests.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.LanSession = factory();
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var K = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ];

  function utf8(text) {
    if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(String(text));
    return Uint8Array.from(Buffer.from(String(text), 'utf8'));
  }

  function sha256(bytes) {
    var len = bytes.length;
    var padded = new Uint8Array(((len + 9 + 63) >> 6) << 6);
    padded.set(bytes);
    padded[len] = 0x80;
    var bits = len * 8;
    var view = new DataView(padded.buffer);
    view.setUint32(padded.length - 4, bits >>> 0);
    view.setUint32(padded.length - 8, Math.floor(bits / 0x100000000));
    var h = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
    var w = new Array(64);
    for (var off = 0; off < padded.length; off += 64) {
      for (var i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4);
      for (i = 16; i < 64; i++) {
        var a = w[i - 15], b = w[i - 2];
        var s0 = ((a >>> 7) | (a << 25)) ^ ((a >>> 18) | (a << 14)) ^ (a >>> 3);
        var s1 = ((b >>> 17) | (b << 15)) ^ ((b >>> 19) | (b << 13)) ^ (b >>> 10);
        w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
      }
      var A = h[0], B = h[1], C = h[2], D = h[3], E = h[4], F = h[5], G = h[6], H = h[7];
      for (i = 0; i < 64; i++) {
        var S1 = ((E >>> 6) | (E << 26)) ^ ((E >>> 11) | (E << 21)) ^ ((E >>> 25) | (E << 7));
        var t1 = (H + S1 + ((E & F) ^ (~E & G)) + K[i] + w[i]) | 0;
        var S0 = ((A >>> 2) | (A << 30)) ^ ((A >>> 13) | (A << 19)) ^ ((A >>> 22) | (A << 10));
        var t2 = (S0 + ((A & B) ^ (A & C) ^ (B & C))) | 0;
        H = G; G = F; F = E; E = (D + t1) | 0; D = C; C = B; B = A; A = (t1 + t2) | 0;
      }
      h[0] = (h[0] + A) | 0; h[1] = (h[1] + B) | 0; h[2] = (h[2] + C) | 0; h[3] = (h[3] + D) | 0;
      h[4] = (h[4] + E) | 0; h[5] = (h[5] + F) | 0; h[6] = (h[6] + G) | 0; h[7] = (h[7] + H) | 0;
    }
    var out = new Uint8Array(32);
    var ov = new DataView(out.buffer);
    for (i = 0; i < 8; i++) ov.setUint32(i * 4, h[i] >>> 0);
    return out;
  }

  function hmac(key, message) {
    var k = typeof key === 'string' ? utf8(key) : key;
    if (k.length > 64) k = sha256(k);
    var block = new Uint8Array(64);
    block.set(k);
    var inner = new Uint8Array(64);
    var outer = new Uint8Array(64);
    for (var i = 0; i < 64; i++) { inner[i] = block[i] ^ 0x36; outer[i] = block[i] ^ 0x5c; }
    var msg = typeof message === 'string' ? utf8(message) : message;
    var a = new Uint8Array(64 + msg.length); a.set(inner); a.set(msg, 64);
    var ih = sha256(a);
    var b = new Uint8Array(96); b.set(outer); b.set(ih, 64);
    return sha256(b);
  }

  function hex(bytes) {
    var s = '';
    for (var i = 0; i < bytes.length; i++) s += (bytes[i] < 16 ? '0' : '') + bytes[i].toString(16);
    return s;
  }

  function randomHex(n) {
    var b = new Uint8Array(n);
    var c = typeof crypto !== 'undefined' && crypto.getRandomValues ? crypto : (typeof require === 'function' ? require('crypto').webcrypto : null);
    if (!c) throw new Error('no secure random source');
    c.getRandomValues(b);
    return hex(b);
  }

  /**
   * client = LanSession.create({ip, password, post(url, bodyObject) -> Promise<{status, body}>})
   * client.send(commandObject) -> Promise<replies[]>; logs in on first use and again
   * after 401 (session expired / device rebooted). Throws Error with .status:
   *   404 firmware without sessions (caller may use legacy POST /lan),
   *   403 wrong password, 429 locked (.retry seconds).
   */
  function create(opts) {
    var session = null; // {sid, key, seq}

    async function call(path, body) {
      var res = await opts.post('http://' + opts.ip + path, body);
      if (res.status >= 400) {
        var b = res.body || {};
        var err = new Error(b.error || ('HTTP ' + res.status));
        err.status = res.status;
        if (b.retry) err.retry = b.retry;
        throw err;
      }
      return res.body || {};
    }

    async function login() {
      var hello = await call('/lan/hello', {});
      var cn = randomHex(16);
      var suffix = hello.ch + '|' + cn;
      try {
        var r = await call('/lan/login', { ch: hello.ch, cn: cn, pf: hex(hmac(opts.password, 'login|' + suffix)) });
        session = { sid: r.sid, key: hmac(opts.password, 'session|' + suffix), seq: 0 };
      } catch (e) {
        if (e.status === 401) { e.status = 403; e.message = 'sai mật khẩu thiết bị'; }
        throw e;
      }
    }

    async function send(command) {
      var data = JSON.stringify(command);
      for (var attempt = 0; attempt < 2; attempt++) {
        if (!session) await login();
        var seq = ++session.seq;
        var mac = hex(hmac(session.key, session.sid + '|' + seq + '|' + data));
        try {
          var r = await call('/lan/s', { sid: session.sid, seq: seq, data: data, mac: mac });
          return { ip: r.ip, data: Array.isArray(r.data) ? r.data : [] };
        } catch (e) {
          if ((e.status === 401 || e.status === 409) && attempt === 0) { session = null; continue; }
          throw e;
        }
      }
    }

    async function logout() {
      if (!session) return;
      var s = session;
      session = null;
      var seq = ++s.seq;
      await call('/lan/logout', { sid: s.sid, seq: seq, mac: hex(hmac(s.key, s.sid + '|' + seq + '|logout')) }).catch(function () {});
    }

    return { send: send, logout: logout, hasSession: function () { return !!session; } };
  }

  return { create: create, sha256: sha256, hmac: hmac, hex: hex, utf8: utf8 };
}));
