'use strict';
const fs = require('fs');
const https = require('https');

/**
 * HTTPS server for service-to-service APIs. Mutual TLS is mandatory: the client
 * certificate must chain to the service CA (`tls.ca`, a CA dedicated to service
 * identities, not the MQTT device CA), and its subject CN is the caller identity
 * passed to the router's authorisation policy.
 */
function readFile(file, name) {
  if (!file) throw new Error(name + ' is not configured.');
  return fs.readFileSync(file);
}

/** Loads {ca, cert, key} from paths; each server gets only its own key. */
function loadTls({ caFile, certFile, keyFile }, prefix = 'SERVICE_TLS') {
  return {
    ca: readFile(caFile, prefix + '_CA'),
    cert: readFile(certFile, prefix + '_CERT'),
    key: readFile(keyFile, prefix + '_KEY'),
  };
}

function peerIdentity(socket) {
  if (!socket.authorized) return null;
  const peer = socket.getPeerCertificate();
  return peer && peer.subject && typeof peer.subject.CN === 'string' ? peer.subject.CN : null;
}

function createServiceServer({ tls, router, maxBodyBytes = 64 * 1024, log = console }) {
  const server = https.createServer({
    ca: tls.ca, cert: tls.cert, key: tls.key,
    requestCert: true,
    rejectUnauthorized: true,
    minVersion: 'TLSv1.2',
  }, (req, res) => {
    const chunks = [];
    let size = 0;
    let aborted = false;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBodyBytes && !aborted) {
        aborted = true;
        send(res, 413, { error: { code: 'payload_too_large', message: 'Request body too large.' } });
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', async () => {
      if (aborted) return;
      let body = {};
      if (size) {
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch (_) {
          return send(res, 400, { error: { code: 'invalid_json', message: 'Body must be JSON.' } });
        }
      }
      const identity = peerIdentity(req.socket);
      const out = await router.dispatch({ method: req.method, url: req.url, identity, headers: req.headers, body });
      if (out.status >= 400 && log.info) log.info('[service-mesh] ' + (identity || '?') + ' ' + req.method + ' ' + req.url + ' -> ' + out.status);
      send(res, out.status, out.body);
    });
  });
  return server;
}

function send(res, status, body) {
  if (res.headersSent) return;
  const payload = JSON.stringify(body == null ? {} : body);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(payload) });
  res.end(payload);
}

module.exports = { createServiceServer, loadTls, peerIdentity };
