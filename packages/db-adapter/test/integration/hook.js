// Resolve the packages as the applications will after `npm install` / `yarn`.
'use strict';

const path = require('path');
const Module = require('module');

const PACKAGES = path.resolve(__dirname, '../../..');
const MAP = {
  'db-adapter': path.join(PACKAGES, 'db-adapter/index.js'),
  mongoose: path.join(PACKAGES, 'db-adapter-mongoose/index.js'),
};
const original = Module._resolveFilename;
Module._resolveFilename = function resolve(request, ...rest) {
  if (MAP[request]) return MAP[request];
  try {
    return original.call(this, request, ...rest);
  } catch (error) {
    if (request === 'dotenv' && error.code === 'MODULE_NOT_FOUND') return path.join(__dirname, 'dotenv-stub.js');
    throw error;
  }
};
