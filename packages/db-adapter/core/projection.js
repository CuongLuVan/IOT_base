'use strict';

const { isPlainObject, cloneValue, toNumber } = require('./types');
const { splitPath } = require('./paths');
const { MongoServerError, NotSupportedError, badValue } = require('../errors');

/**
 * find() projection: inclusion / exclusion, dot notation, arrays, $slice.
 * Returns null when the projection keeps the whole document.
 */
function compileProjection(spec) {
  if (spec === undefined || spec === null) return null;
  if (!isPlainObject(spec)) throw badValue('projection must be an object');
  const keys = Object.keys(spec);
  if (keys.length === 0) return null;

  let mode = null; // 'include' | 'exclude'
  let includeId = true;
  const tree = {};
  const slices = [];

  for (const key of keys) {
    const value = spec[key];
    if (isPlainObject(value)) {
      const op = Object.keys(value)[0];
      if (op === '$slice') {
        slices.push({ path: key, spec: value.$slice });
        continue;
      }
      throw new NotSupportedError(`Projection operator / expression ${JSON.stringify(value)} on "${key}" is not supported by db-adapter`);
    }
    if (typeof value === 'string' || Array.isArray(value)) {
      throw new NotSupportedError(`Projection expression on "${key}" is not supported in find() by db-adapter; use aggregate()`);
    }
    const include = typeof value === 'boolean' ? value : toNumber(value) !== 0;
    if (key === '_id') {
      includeId = include;
      if (include) addPath(tree, key);
      continue;
    }
    const keyMode = include ? 'include' : 'exclude';
    if (mode && mode !== keyMode) {
      throw new MongoServerError(
        `Cannot do ${keyMode === 'include' ? 'inclusion' : 'exclusion'} on field ${key} in ${mode === 'include' ? 'inclusion' : 'exclusion'} projection`,
        31254,
        'Location31254',
      );
    }
    mode = keyMode;
    addPath(tree, key);
  }
  // Only _id given: { _id: 1 } keeps only _id, { _id: 0 } removes it.
  if (!mode) mode = keys.includes('_id') && includeId && slices.length === 0 ? 'include' : 'exclude';
  if (mode === 'include') {
    if (includeId) tree._id = true;
    else delete tree._id;
  } else if (includeId) delete tree._id;
  else tree._id = true;

  return function project(document) {
    let result = mode === 'include' ? include(document, tree) : exclude(document, tree);
    if (slices.length) {
      if (mode === 'include') result = result || {};
      for (const slice of slices) applySlice(mode === 'include' ? document : result, result, slice);
    }
    return result;
  };
}

function addPath(tree, path) {
  const parts = splitPath(path);
  let node = tree;
  for (let index = 0; index < parts.length; index++) {
    const part = parts[index];
    const last = index === parts.length - 1;
    if (node[part] === true || (last && node[part] !== undefined)) {
      throw new MongoServerError(`Path collision at ${path}`, 31250, 'Location31250');
    }
    if (last) node[part] = true;
    else node = node[part] || (node[part] = {});
  }
}

function include(value, tree) {
  if (Array.isArray(value)) {
    return value.filter((item) => isPlainObject(item) || Array.isArray(item)).map((item) => include(item, tree));
  }
  if (!isPlainObject(value)) return undefined;
  const result = {};
  for (const key of Object.keys(value)) {
    const node = tree[key];
    if (node === undefined) continue;
    if (node === true) {
      result[key] = cloneValue(value[key]);
      continue;
    }
    const inner = value[key];
    if (isPlainObject(inner) || Array.isArray(inner)) result[key] = include(inner, node);
  }
  return result;
}

function exclude(value, tree) {
  if (Array.isArray(value)) return value.map((item) => (isPlainObject(item) || Array.isArray(item) ? exclude(item, tree) : cloneValue(item)));
  if (!isPlainObject(value)) return cloneValue(value);
  const result = {};
  for (const key of Object.keys(value)) {
    const node = tree[key];
    if (node === true) continue;
    if (node === undefined) result[key] = cloneValue(value[key]);
    else result[key] = exclude(value[key], node);
  }
  return result;
}

function applySlice(source, result, { path, spec }) {
  const parts = splitPath(path);
  let from = source;
  let to = result;
  for (let index = 0; index < parts.length - 1; index++) {
    if (!isPlainObject(from) || !isPlainObject(from[parts[index]])) return;
    from = from[parts[index]];
    if (!isPlainObject(to[parts[index]])) to[parts[index]] = {};
    to = to[parts[index]];
  }
  const key = parts[parts.length - 1];
  const array = from && from[key];
  if (!Array.isArray(array)) {
    if (array !== undefined && to !== from) to[key] = cloneValue(array);
    return;
  }
  let skip = 0;
  let limit;
  if (Array.isArray(spec)) {
    [skip, limit] = spec.map(toNumber);
    if (skip < 0) skip = Math.max(array.length + skip, 0);
  } else {
    limit = toNumber(spec);
    if (limit < 0) {
      skip = Math.max(array.length + limit, 0);
      limit = -limit;
    }
  }
  to[key] = cloneValue(array.slice(skip, skip + limit));
}

module.exports = { compileProjection };
