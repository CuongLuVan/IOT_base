'use strict';

const path = require('path');
const { createRequire } = require('module');

/**
 * Loads a module of the sibling package db-adapter: next to this package in the
 * repository (npm "file:" links) or from the application's node_modules (yarn copies).
 */
function requireCore(subpath) {
  try {
    return require(path.join(__dirname, '..', '..', 'db-adapter', subpath));
  } catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND' || !String(error.message).includes('db-adapter')) throw error;
  }
  const bases = [require.main && require.main.filename, path.join(process.cwd(), 'noop.js')].filter(Boolean);
  for (const base of bases) {
    try {
      return createRequire(base)(`db-adapter/${subpath}`);
    } catch (error) {
      if (error.code !== 'MODULE_NOT_FOUND') throw error;
    }
  }
  throw new Error('db-adapter-mongoose cần package "db-adapter" (thêm "db-adapter": "file:../packages/db-adapter" vào package.json của ứng dụng)');
}

module.exports = { requireCore };
