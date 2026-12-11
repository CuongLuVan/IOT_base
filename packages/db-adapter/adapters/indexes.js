'use strict';

const { isPlainObject, toNumber } = require('../core/types');
const { splitPath } = require('../core/paths');
const { NotSupportedError, badValue } = require('../errors');

/** 'a' | ['a', 'b'] | { a: 1, b: -1 } | [['a', 1]] -> { a: 1, b: -1 } */
function normalizeIndexKeys(keys) {
  let entries;
  if (typeof keys === 'string') entries = [[keys, 1]];
  else if (Array.isArray(keys)) entries = keys.map((item) => (Array.isArray(item) ? item : typeof item === 'string' ? [item, 1] : Object.entries(item)[0]));
  else if (keys instanceof Map) entries = Array.from(keys.entries());
  else if (isPlainObject(keys)) entries = Object.entries(keys);
  else throw badValue('index keys must be an object');
  if (!entries.length) throw badValue('Index keys cannot be empty');
  const result = {};
  for (const [path, direction] of entries) {
    splitPath(path);
    if (typeof direction === 'string') {
      throw new NotSupportedError(`Index type "${direction}" (${path}) is not supported by db-adapter`);
    }
    const value = toNumber(direction);
    if (value !== 1 && value !== -1) throw badValue(`Values in the index key pattern can only be 1 or -1 (${path})`);
    result[path] = value;
  }
  return result;
}

function defaultIndexName(keys) {
  return Object.entries(keys).map(([path, direction]) => `${path}_${direction}`).join('_');
}

function idIndex() {
  return { v: 2, key: { _id: 1 }, name: '_id_' };
}

module.exports = { normalizeIndexKeys, defaultIndexName, idIndex };
