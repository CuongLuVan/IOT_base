'use strict';

const {
  bsonType, bsonTypeAlias, isPlainObject, compareValues, valuesEqual, toRegExp, toNumber,
} = require('./types');
const { splitPath, anyPathValue } = require('./paths');
const { badValue, NotSupportedError } = require('../errors');

/**
 * Compiles a MongoDB query filter into a predicate (document) => boolean.
 * Unknown or unsupported operators throw when the filter is compiled, never silently.
 *
 * compileFilter(filter).fieldConditions lists { path, op, value } of the top-level AND
 * (used by the SQL translator and upsert seeding).
 */

const TYPE_CODES = Object.freeze({
  1: 'double', 2: 'string', 3: 'object', 4: 'array', 5: 'binData', 7: 'objectId', 8: 'bool', 9: 'date',
  10: 'null', 11: 'regex', 16: 'int', 17: 'timestamp', 18: 'long', 19: 'decimal', '-1': 'minKey', 127: 'maxKey',
});
const TYPE_NAMES = new Set(Object.values(TYPE_CODES).concat('number'));

const UNSUPPORTED_FIELD_OPS = new Set([
  '$geoWithin', '$geoIntersects', '$near', '$nearSphere', '$bitsAllSet', '$bitsAnySet', '$bitsAllClear', '$bitsAnyClear',
  '$text', '$where', '$expr', '$jsonSchema',
]);
const UNSUPPORTED_TOP_OPS = new Set(['$where', '$expr', '$text', '$jsonSchema', '$sampleRate']);

function isOperatorObject(value) {
  if (!isPlainObject(value)) return false;
  const keys = Object.keys(value);
  return keys.length > 0 && keys[0].startsWith('$');
}

function regexOf(value) {
  return toRegExp(value);
}

// ---- leaf predicates (value = one value reached by the path; undefined = missing) -------

function equalsLeaf(operand) {
  const regex = regexOf(operand);
  if (regex) {
    return (value, whole) => {
      if (typeof value === 'string') return regex.test(value);
      if (bsonType(value) === 'regex') return valuesEqual(value, operand);
      return !whole && Array.isArray(value) && value.some((item) => (typeof item === 'string' ? regex.test(item) : bsonType(item) === 'regex' && valuesEqual(item, operand)));
    };
  }
  if (operand === null || operand === undefined) {
    return (value, whole) => value === undefined || value === null || (!whole && Array.isArray(value) && value.some((item) => item === null));
  }
  return (value, whole) => {
    if (valuesEqual(value, operand)) return true;
    return !whole && Array.isArray(value) && value.some((item) => valuesEqual(item, operand));
  };
}

function compareLeaf(op, operand) {
  if (bsonType(operand) === 'regex') throw badValue(`Can't have RegEx as arg to ${op}`);
  const rank = bsonType(operand);
  const test = (value) => {
    const type = value === undefined ? 'null' : bsonType(value);
    if (type !== rank) {
      // MinKey / MaxKey operands compare with every type.
      if (rank === 'minKey') return op === '$gt' || op === '$gte';
      if (rank === 'maxKey') return op === '$lt' || op === '$lte';
      return false;
    }
    if (rank === 'null') return op === '$gte' || op === '$lte';
    const result = compareValues(value, operand);
    switch (op) {
      case '$gt':
        return result > 0;
      case '$gte':
        return result >= 0;
      case '$lt':
        return result < 0;
      default:
        return result <= 0;
    }
  };
  return (value, whole) => test(value) || (!whole && Array.isArray(value) && value.some(test));
}

function typeLeaf(spec) {
  const list = (Array.isArray(spec) ? spec : [spec]).map((item) => {
    const name = typeof item === 'number' || /^-?\d+$/.test(String(item)) ? TYPE_CODES[String(Number(item))] : item;
    if (!TYPE_NAMES.has(name)) throw badValue(`Unknown type name alias: ${item}`);
    return name;
  });
  const matches = (value) => {
    if (value === undefined) return false;
    const general = bsonType(value);
    return list.some((name) => name === general || name === bsonTypeAlias(value) || (name === 'number' && general === 'number'));
  };
  return (value, whole) => {
    if (value === undefined) return false;
    if (matches(value)) return true;
    return !whole && Array.isArray(value) && value.some((item) => !Array.isArray(item) && matches(item));
  };
}

function regexLeaf(pattern, options) {
  let regex;
  if (pattern instanceof RegExp || (pattern && pattern._bsontype === 'BSONRegExp')) {
    const base = regexOf(pattern);
    regex = options !== undefined ? new RegExp(base.source, String(options).replace(/[^imsu]/g, '')) : base;
  } else if (typeof pattern === 'string') {
    const flags = String(options || '');
    if (/[^imsxu]/.test(flags)) throw badValue(`invalid flag in regex options: ${flags}`);
    let source = pattern;
    if (flags.includes('x')) source = source.replace(/\\#/g, '\u0000').replace(/#[^\n]*|\s+/g, '').replace(/\u0000/g, '\\#');
    regex = new RegExp(source, flags.replace(/[^imsu]/g, ''));
  } else {
    throw badValue('$regex has to be a string');
  }
  const test = (value) => typeof value === 'string' && regex.test(value);
  return (value, whole) => test(value) || (!whole && Array.isArray(value) && value.some(test));
}

function inLeaf(values, op = '$in') {
  if (!Array.isArray(values)) throw badValue(`${op} needs an array`);
  const tests = values.map((item) => {
    if (isOperatorObject(item)) throw badValue(`cannot nest $ under ${op}`);
    return equalsLeaf(item);
  });
  return (value, whole) => tests.some((test) => test(value, whole));
}

function allLeaf(values) {
  if (!Array.isArray(values)) throw badValue('$all needs an array');
  if (values.length === 0) return () => false;
  const tests = values.map((item) => {
    if (isPlainObject(item) && Object.keys(item)[0] === '$elemMatch') return elemMatchLeaf(item.$elemMatch);
    return equalsLeaf(item);
  });
  return (value, whole) => tests.every((test) => test(value, whole));
}

function sizeLeaf(size) {
  const number = toNumber(size);
  if (!Number.isInteger(number)) throw badValue('$size needs a number');
  return (value) => Array.isArray(value) && value.length === number;
}

function modLeaf(spec) {
  if (!Array.isArray(spec) || spec.length !== 2) throw badValue('malformed mod, needs to be an array of 2 elements');
  const divisor = Math.trunc(toNumber(spec[0]));
  const remainder = Math.trunc(toNumber(spec[1]));
  if (!divisor) throw badValue('divisor cannot be 0');
  const test = (value) => bsonType(value) === 'number' && Math.trunc(toNumber(value)) % divisor === remainder;
  return (value, whole) => test(value) || (!whole && Array.isArray(value) && value.some(test));
}

function elemMatchLeaf(spec) {
  if (!isPlainObject(spec)) throw badValue('$elemMatch needs an Object');
  const keys = Object.keys(spec);
  const valueForm = keys.length > 0 && keys.every((key) => key.startsWith('$') && !['$and', '$or', '$nor'].includes(key));
  let test;
  if (valueForm) {
    // { $elemMatch: { $gte: 80, $lt: 85 } }: one element satisfies every operator.
    const ops = compileOperators(spec, { scalar: true });
    test = (element) => ops(element);
  } else {
    const match = compileFilter(spec);
    test = (element) => isPlainObject(element) && match(element);
  }
  return (value) => Array.isArray(value) && value.some(test);
}

/**
 * Operator object of one field -> leaf predicate.
 * scalar: apply to the value itself without array expansion ($elemMatch value form).
 */
function compileOperators(spec, { scalar = false } = {}) {
  const leaves = [];
  const keys = Object.keys(spec);
  for (const op of keys) {
    const operand = spec[op];
    if (!op.startsWith('$')) throw badValue(`unknown operator: ${op}`);
    if (UNSUPPORTED_FIELD_OPS.has(op)) throw new NotSupportedError(`Query operator ${op} is not supported by db-adapter`);
    switch (op) {
      case '$eq':
        leaves.push(equalsLeaf(operand));
        break;
      case '$ne': {
        if (bsonType(operand) === 'regex') throw badValue("Can't have regex as arg to $ne.");
        const eq = equalsLeaf(operand);
        leaves.push({ negate: eq });
        break;
      }
      case '$gt':
      case '$gte':
      case '$lt':
      case '$lte':
        leaves.push(compareLeaf(op, operand));
        break;
      case '$in':
        leaves.push(inLeaf(operand));
        break;
      case '$nin':
        leaves.push({ negate: inLeaf(operand, '$nin') });
        break;
      case '$exists': {
        const exists = (value) => value !== undefined;
        leaves.push(operand ? exists : { negate: exists });
        break;
      }
      case '$type':
        leaves.push(typeLeaf(operand));
        break;
      case '$regex':
        leaves.push(regexLeaf(operand, spec.$options));
        break;
      case '$options':
        if (!('$regex' in spec)) throw badValue('$options needs a $regex');
        break;
      case '$all':
        leaves.push(allLeaf(operand));
        break;
      case '$elemMatch':
        leaves.push(elemMatchLeaf(operand));
        break;
      case '$size':
        leaves.push(sizeLeaf(operand));
        break;
      case '$mod':
        leaves.push(modLeaf(operand));
        break;
      case '$not': {
        let inner;
        if (bsonType(operand) === 'regex') inner = scalar ? regexLeaf(operand) : [regexLeaf(operand)];
        else if (isOperatorObject(operand)) inner = compileOperators(operand, { scalar });
        else throw badValue('$not needs a regex or a document');
        // NOT of the whole field condition (not of one reached value).
        leaves.push({ not: inner });
        break;
      }
      case '$comment':
        break;
      default:
        throw badValue(`unknown operator: ${op}`);
    }
  }
  if (scalar) {
    const tests = leaves.map((leaf) => {
      if (typeof leaf === 'function') return leaf;
      if (leaf.not) return (value) => !leaf.not(value);
      return (value) => !leaf.negate(value);
    });
    return (value) => tests.every((test) => test(value));
  }
  return leaves;
}

function fieldPredicate(path, condition) {
  const parts = splitPath(path);
  let leaves;
  if (isOperatorObject(condition)) {
    const keys = Object.keys(condition);
    if (keys.some((key) => !key.startsWith('$'))) {
      throw badValue(`unknown operator: ${keys.find((key) => !key.startsWith('$'))}`);
    }
    leaves = compileOperators(condition);
  } else {
    leaves = [equalsLeaf(condition)];
  }
  return leavesPredicate(parts, leaves);
}

// Negations ($ne, $nin, $exists: false) are "no reached value matches the positive form";
// $not negates the whole condition of the field.
function leavesPredicate(parts, leaves) {
  const tests = leaves.map((leaf) => {
    if (typeof leaf === 'function') return (document) => anyPathValue(document, parts, leaf);
    if (leaf.not) {
      const inner = leavesPredicate(parts, leaf.not);
      return (document) => !inner(document);
    }
    return (document) => !anyPathValue(document, parts, leaf.negate);
  });
  if (tests.length === 1) return tests[0];
  return (document) => tests.every((test) => test(document));
}

function logical(op, clauses) {
  if (!Array.isArray(clauses) || clauses.length === 0) throw badValue(`${op} must be a nonempty array`);
  const predicates = clauses.map((clause) => {
    if (!isPlainObject(clause)) throw badValue(`${op} argument's entries must be objects`);
    return compileFilter(clause);
  });
  if (op === '$and') return (document) => predicates.every((predicate) => predicate(document));
  if (op === '$or') return (document) => predicates.some((predicate) => predicate(document));
  return (document) => !predicates.some((predicate) => predicate(document));
}

function compileFilter(filter) {
  if (filter === undefined || filter === null) filter = {};
  if (!isPlainObject(filter)) throw badValue('query filter must be an object');
  const predicates = [];
  for (const key of Object.keys(filter)) {
    const value = filter[key];
    if (key.startsWith('$')) {
      if (UNSUPPORTED_TOP_OPS.has(key)) throw new NotSupportedError(`Query operator ${key} is not supported by db-adapter`);
      if (key === '$comment') continue;
      if (key === '$and' || key === '$or' || key === '$nor') {
        predicates.push(logical(key, value));
        continue;
      }
      throw badValue(`unknown top level operator: ${key}`);
    }
    // The driver serializes undefined as null (ignoreUndefined: false): { a: undefined } is { a: null }.
    predicates.push(fieldPredicate(key, value === undefined ? null : value));
  }
  if (predicates.length === 0) return () => true;
  if (predicates.length === 1) return predicates[0];
  return (document) => predicates.every((predicate) => predicate(document));
}

/**
 * Equality conditions of a filter (top level and $and), used to seed an upserted document.
 * Returns [{ path, value }].
 */
function equalityFields(filter, out = []) {
  if (!isPlainObject(filter)) return out;
  for (const key of Object.keys(filter)) {
    const value = filter[key];
    if (key === '$and' && Array.isArray(value)) {
      value.forEach((clause) => equalityFields(clause, out));
    } else if (!key.startsWith('$')) {
      if (!isOperatorObject(value)) {
        if (!regexOf(value)) out.push({ path: key, value });
      } else if (Object.keys(value).length === 1 && '$eq' in value) {
        out.push({ path: key, value: value.$eq });
      }
    }
  }
  return out;
}

module.exports = { compileFilter, equalityFields, isOperatorObject };
