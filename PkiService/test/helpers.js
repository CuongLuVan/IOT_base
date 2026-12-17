'use strict';
// Throwaway CAs for tests (openssl CLI). Also used by mqttBroker / web_manager tests.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

function openssl(args) {
  return execFileSync('openssl', args, { stdio: ['ignore', 'pipe', 'pipe'] });
}

function hasOpenssl() {
  try { openssl(['version']); return true; } catch (_) { return false; }
}

/** Self-signed CA (P-256 by default) in a new temp dir: {dir, certFile, keyFile}. */
function makeCa({ cn = 'test-ca', curve = 'P-256', rsa = false, days = 30, dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-')) } = {}) {
  const keyFile = path.join(dir, cn + '.key');
  fs.writeFileSync(keyFile, rsa
    ? openssl(['genpkey', '-algorithm', 'RSA', '-pkeyopt', 'rsa_keygen_bits:2048'])
    : openssl(['genpkey', '-algorithm', 'EC', '-pkeyopt', 'ec_paramgen_curve:' + curve]));
  const certFile = path.join(dir, cn + '.crt');
  openssl(['req', '-x509', '-new', '-key', keyFile, '-subj', '/CN=' + cn, '-days', String(days), '-out', certFile,
    '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign']);
  return { dir, certFile, keyFile };
}

/** Intermediate CA signed by parent: {certFile, keyFile, chainFile (intermediate + root)}. */
function makeIntermediate(parent, { cn = 'test-intermediate' } = {}) {
  const keyFile = path.join(parent.dir, cn + '.key');
  fs.writeFileSync(keyFile, openssl(['genpkey', '-algorithm', 'EC', '-pkeyopt', 'ec_paramgen_curve:P-256']));
  const csr = path.join(parent.dir, cn + '.csr');
  openssl(['req', '-new', '-key', keyFile, '-subj', '/CN=' + cn, '-out', csr]);
  const ext = path.join(parent.dir, cn + '.ext');
  fs.writeFileSync(ext, 'basicConstraints=critical,CA:TRUE,pathlen:0\nkeyUsage=critical,keyCertSign,cRLSign\n');
  const certFile = path.join(parent.dir, cn + '.crt');
  openssl(['x509', '-req', '-in', csr, '-CA', parent.certFile, '-CAkey', parent.keyFile, '-set_serial', '0x1234', '-days', '30', '-extfile', ext, '-out', certFile]);
  const chainFile = path.join(parent.dir, cn + '-chain.pem');
  fs.writeFileSync(chainFile, fs.readFileSync(certFile, 'utf8') + fs.readFileSync(parent.certFile, 'utf8'));
  return { dir: parent.dir, certFile, keyFile, chainFile };
}

const silent = { warn() {}, info() {}, error() {}, log() {} };

module.exports = { openssl, hasOpenssl, makeCa, makeIntermediate, silent };
