#!/usr/bin/env node
'use strict';
/**
 * Checks a CA chain before it is used or before the CA structure changes.
 *
 *   node bin/check-ca-chain.js --chain ca-chain.pem [--key ca.key] [--candidate new-chain.pem]
 *
 * Exit code 1 when the chain (or the candidate) fails: not P-256, not a CA,
 * broken signatures, expired, key mismatch, or a root larger than the device
 * EEPROM CA region. With --candidate, also reports whether the root changes
 * (every device must then be re-provisioned before the switch).
 */
const fs = require('fs');
const { verifyCaChain, compareChains } = require('../src/caChain.js');

function arg(name) {
  const i = process.argv.indexOf('--' + name);
  return i > 0 ? process.argv[i + 1] : null;
}

const chainFile = arg('chain');
if (!chainFile) {
  console.error('usage: check-ca-chain.js --chain <pem> [--key <pem>] [--candidate <pem>]');
  process.exit(2);
}
const chainPem = fs.readFileSync(chainFile, 'utf8');
const keyFile = arg('key');
const report = { current: verifyCaChain({ chainPem, caKeyPem: keyFile ? fs.readFileSync(keyFile, 'utf8') : null }) };
delete report.current.espTrustAnchor.pem;
let ok = report.current.ok;
const candidateFile = arg('candidate');
if (candidateFile) {
  const candidatePem = fs.readFileSync(candidateFile, 'utf8');
  report.candidate = verifyCaChain({ chainPem: candidatePem });
  delete report.candidate.espTrustAnchor.pem;
  report.comparison = compareChains(chainPem, candidatePem);
  ok = ok && report.candidate.ok;
}
console.log(JSON.stringify(report, null, 2));
process.exit(ok ? 0 : 1);
