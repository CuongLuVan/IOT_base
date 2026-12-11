'use strict';

const { isPlainObject } = require('./types');

const pathCache = new Map();

function splitPath(path) {
  let parts = pathCache.get(path);
  if (!parts) {
    if (typeof path !== 'string' || path === '' || path.split('.').some((part) => part === '')) {
      throw new TypeError(`Invalid field path "${path}"`);
    }
    parts = path.split('.');
    if (pathCache.size > 5000) pathCache.clear();
    pathCache.set(path, parts);
  }
  return parts;
}

const isIndex = (part) => /^\d+$/.test(part);

/**
 * Evaluates predicate(leafValue, whole) along a dotted path the way MongoDB queries do:
 * - an array met before the end of the path is traversed through its object elements
 *   (scalars, nulls and nested arrays inside it yield nothing);
 * - a numeric part also selects the array element at that position; a leaf reached that
 *   way is compared as a whole (whole = true: the leaf predicate must not expand it);
 * - a scalar or missing value met outside an array counts as a missing leaf (undefined).
 * Returns true when at least one reached value satisfies the predicate.
 */
function anyPathValue(value, parts, predicate, index = 0, viaIndex = false) {
  if (index === parts.length) return predicate(value, viaIndex);
  const part = parts[index];
  if (Array.isArray(value)) {
    if (isIndex(part) && Number(part) < value.length && anyPathValue(value[Number(part)], parts, predicate, index + 1, true)) {
      return true;
    }
    for (const element of value) {
      if (isPlainObject(element) && anyPathValue(element[part], parts, predicate, index + 1, false)) return true;
    }
    return false;
  }
  if (isPlainObject(value)) return anyPathValue(value[part], parts, predicate, index + 1, false);
  if (viaIndex) return false;
  return predicate(undefined, false);
}

/** All values reached by a dotted path (arrays traversed); used by sort / distinct. */
function collectPathValues(value, parts, out = [], index = 0) {
  if (index === parts.length) {
    out.push(value);
    return out;
  }
  const part = parts[index];
  if (Array.isArray(value)) {
    if (isIndex(part) && Number(part) < value.length) return collectPathValues(value[Number(part)], parts, out, index + 1);
    for (const element of value) {
      if (isPlainObject(element)) collectPathValues(element, parts, out, index);
    }
    return out;
  }
  if (isPlainObject(value)) return collectPathValues(value[part], parts, out, index + 1);
  out.push(undefined);
  return out;
}

/** Plain value at a dotted path without array traversal (aggregation "$a.b" for objects). */
function getPath(document, path) {
  let value = document;
  for (const part of splitPath(path)) {
    if (value === null || value === undefined) return undefined;
    if (Array.isArray(value)) {
      if (isIndex(part)) {
        value = value[Number(part)];
        continue;
      }
      return value.map((element) => (isPlainObject(element) ? getPath(element, part) : undefined)).filter((item) => item !== undefined);
    }
    if (!isPlainObject(value)) return undefined;
    value = value[part];
  }
  return value;
}

function pathError(message) {
  const error = new Error(message);
  error.code = 28;
  error.codeName = 'PathNotViable';
  return error;
}

/** Sets a value at a dotted path, creating intermediate objects (update operators). */
function setPath(document, path, value) {
  const parts = splitPath(path);
  let target = document;
  for (let index = 0; index < parts.length - 1; index++) {
    const part = parts[index];
    let next = Array.isArray(target) ? target[Number(part)] : target[part];
    if (next === undefined || next === null) {
      if (Array.isArray(target) && !isIndex(part)) throw pathError(`Cannot create field '${part}' in element ${JSON.stringify(target)}`);
      next = {};
      if (Array.isArray(target)) {
        while (target.length < Number(part)) target.push(null);
      }
      target[part] = next;
    } else if (typeof next !== 'object' || (!Array.isArray(next) && !isPlainObject(next))) {
      throw pathError(`Cannot create field '${parts[index + 1]}' in element {${part}: ${JSON.stringify(next)}}`);
    }
    target = next;
  }
  const last = parts[parts.length - 1];
  if (Array.isArray(target)) {
    if (!isIndex(last)) throw pathError(`Cannot create field '${last}' in an array`);
    while (target.length < Number(last)) target.push(null);
  }
  target[last] = value;
}

/** Container + key of a dotted path, or null when the path does not exist. */
function locate(document, path) {
  const parts = splitPath(path);
  let target = document;
  for (let index = 0; index < parts.length - 1; index++) {
    if (target === null || typeof target !== 'object') return null;
    target = Array.isArray(target) ? (isIndex(parts[index]) ? target[Number(parts[index])] : undefined) : target[parts[index]];
  }
  if (target === null || typeof target !== 'object' || (!Array.isArray(target) && !isPlainObject(target))) return null;
  const key = parts[parts.length - 1];
  if (Array.isArray(target) && !isIndex(key)) return null;
  return { target, key };
}

function unsetPath(document, path) {
  const found = locate(document, path);
  if (!found || !(found.key in found.target)) return false;
  // $unset on an array element sets it to null (the array keeps its length).
  if (Array.isArray(found.target)) found.target[Number(found.key)] = null;
  else delete found.target[found.key];
  return true;
}

module.exports = { splitPath, anyPathValue, collectPathValues, getPath, setPath, unsetPath, locate, isIndex };
