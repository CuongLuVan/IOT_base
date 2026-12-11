'use strict';

const { compareValues, isPlainObject, toNumber, MinKey } = require('./types');
const { splitPath, collectPathValues } = require('./paths');
const { MongoServerError, NotSupportedError, badValue } = require('../errors');

const EMPTY_ARRAY = new MinKey();

/** { a: 1, b: -1 } | [['a', 1], ['b', -1]] | Map | 'a' -> [{ path, parts, direction }] */
function normalizeSort(spec) {
  if (spec === undefined || spec === null) return [];
  let entries;
  if (typeof spec === 'string') entries = [[spec, 1]];
  else if (spec instanceof Map) entries = Array.from(spec.entries());
  else if (Array.isArray(spec)) {
    entries = spec.length === 2 && typeof spec[0] === 'string' && !Array.isArray(spec[1]) ? [spec] : spec.map((item) => (Array.isArray(item) ? item : [item, 1]));
  } else if (isPlainObject(spec)) entries = Object.entries(spec);
  else throw badValue('sort must be an object');
  return entries.map(([path, direction]) => {
    if (isPlainObject(direction)) throw new NotSupportedError(`Sort by ${JSON.stringify(direction)} is not supported by db-adapter`);
    let value = direction;
    if (value === 'asc' || value === 'ascending') value = 1;
    if (value === 'desc' || value === 'descending') value = -1;
    value = toNumber(value);
    if (value !== 1 && value !== -1) throw badValue(`Invalid sort direction ${JSON.stringify(direction)} for "${path}"`);
    return { path, parts: splitPath(path), direction: value };
  });
}

/**
 * Sort key of one field (MongoDB rules): arrays contribute their elements; ascending
 * uses the smallest value, descending the largest; missing is null; an empty array is
 * lower than null.
 */
function sortValue(document, field) {
  const reached = collectPathValues(document, field.parts);
  const values = [];
  let sawEmptyArray = false;
  for (const value of reached) {
    if (Array.isArray(value)) {
      if (value.length === 0) sawEmptyArray = true;
      else values.push(...value);
    } else values.push(value === undefined ? null : value);
  }
  if (values.length === 0) return sawEmptyArray ? EMPTY_ARRAY : null;
  let best = values[0];
  for (let index = 1; index < values.length; index++) {
    const result = compareValues(values[index], best);
    if (field.direction === 1 ? result < 0 : result > 0) best = values[index];
  }
  return best;
}

function sortKeys(document, fields) {
  return fields.map((field) => sortValue(document, field));
}

function compareKeys(a, b, fields) {
  for (let index = 0; index < fields.length; index++) {
    const result = compareValues(a[index], b[index]);
    if (result) return result * fields[index].direction;
  }
  return 0;
}

function sortMemoryError(limit) {
  return new MongoServerError(
    `Sort exceeded memory limit of ${limit} documents (DB_MAX_SORT_DOCS); add a limit or use an engine with SQL sort (sqlite_json1)`,
    292,
    'QueryExceededMemoryLimitNoDiskUseAllowed',
  );
}

/**
 * In-memory sort of an async iterable of documents keeping at most `keep` results
 * (skip + limit) and never more than maxDocs entries.
 */
async function sortIterable(iterable, fields, { keep = Infinity, maxDocs, keyOf = (item) => item } = {}) {
  const buffer = [];
  let sequence = 0;
  const compare = (x, y) => compareKeys(x.key, y.key, fields) || x.sequence - y.sequence;
  const shrink = () => {
    buffer.sort(compare);
    buffer.length = Math.min(buffer.length, keep);
  };
  for await (const item of iterable) {
    buffer.push({ key: sortKeys(keyOf(item), fields), sequence: sequence++, item });
    if (Number.isFinite(keep) && buffer.length >= Math.max(keep * 2, 64)) shrink();
    if (buffer.length > maxDocs) {
      if (Number.isFinite(keep) && keep <= maxDocs) shrink();
      if (buffer.length > maxDocs) throw sortMemoryError(maxDocs);
    }
  }
  shrink();
  return buffer.map((entry) => entry.item);
}

module.exports = { normalizeSort, sortValue, sortKeys, compareKeys, sortIterable, sortMemoryError };
