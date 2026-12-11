'use strict';

const {
  bsonType, bsonTypeAlias, isPlainObject, compareValues, valuesEqual, cloneValue, toNumber, ObjectId, Long, Decimal128,
} = require('./types');
const { getPath, setPath, splitPath, unsetPath } = require('./paths');
const { compileFilter } = require('./QueryMatcher');
const { compileProjection } = require('./projection');
const { normalizeSort, sortIterable } = require('./sort');
const { serialize } = require('./Serializer');
const { MongoServerError, NotSupportedError, badValue } = require('../errors');

/**
 * Aggregation pipeline executed in JavaScript, streaming where the stage allows it.
 * Supported stages: $match $project $addFields $set $unset $sort $skip $limit $count
 * $group $unwind $replaceRoot $replaceWith. Any other stage / operator throws
 * NotSupportedError before the pipeline starts.
 */

const MISSING = undefined;

// ---- expressions ----------------------------------------------------------------------

const EXPRESSION_OPS = new Set([
  '$literal', '$convert', '$toDouble', '$toInt', '$toLong', '$toDecimal', '$toString', '$toDate', '$toBool', '$toObjectId',
  '$cond', '$ifNull', '$eq', '$ne', '$gt', '$gte', '$lt', '$lte', '$cmp', '$and', '$or', '$not',
  '$add', '$subtract', '$multiply', '$divide', '$mod', '$abs', '$floor', '$ceil', '$round', '$trunc',
  '$concat', '$toLower', '$toUpper', '$strLenCP', '$substrCP', '$split', '$size', '$arrayElemAt', '$isArray', '$in',
  '$dateToString', '$year', '$month', '$dayOfMonth', '$hour', '$minute', '$second', '$millisecond',
  '$dayOfWeek', '$dayOfYear', '$type', '$sum', '$avg', '$min', '$max',
]);

function conversionError(message) {
  return new MongoServerError(message, 241, 'ConversionFailure');
}

function isTruthy(value) {
  return !(value === MISSING || value === null || value === false || (bsonType(value) === 'number' && toNumber(value) === 0));
}

// In expressions a missing value is lower than null.
function exprCompare(a, b) {
  if (a === MISSING || b === MISSING) return a === b ? 0 : a === MISSING ? -1 : 1;
  return compareValues(a, b);
}

/** Validates an expression tree (unknown operators fail before execution). */
function checkExpression(expression) {
  if (Array.isArray(expression)) {
    expression.forEach(checkExpression);
    return;
  }
  if (!isPlainObject(expression)) return;
  const keys = Object.keys(expression);
  if (keys.length === 1 && keys[0].startsWith('$')) {
    const op = keys[0];
    if (!EXPRESSION_OPS.has(op)) {
      throw new NotSupportedError(`Aggregation expression ${op} is not supported by db-adapter`);
    }
    if (op === '$literal') return;
    if (op === '$dateToString' && isPlainObject(expression[op]) && typeof expression[op].format === 'string') {
      checkDateFormat(expression[op].format);
    }
    checkExpression(isPlainObject(expression[op]) ? Object.values(expression[op]) : expression[op]);
    return;
  }
  for (const key of keys) {
    if (key.startsWith('$')) throw badValue(`Unrecognized expression '${key}'`);
    checkExpression(expression[key]);
  }
}

function args(spec, count) {
  const list = Array.isArray(spec) ? spec : [spec];
  if (count !== undefined && list.length !== count) throw badValue(`Expression takes exactly ${count} arguments. ${list.length} were passed in.`);
  return list;
}

function evaluate(expression, document, vars) {
  if (typeof expression === 'string' && expression.startsWith('$')) {
    if (expression.startsWith('$$')) {
      const [name, ...rest] = expression.slice(2).split('.');
      let base;
      if (name === 'ROOT' || name === 'CURRENT') base = document;
      else if (name === 'NOW') base = vars.now;
      else if (name === 'REMOVE') return MISSING;
      else if (vars && name in vars) base = vars[name];
      else throw badValue(`Use of undefined variable: ${name}`);
      return rest.length ? getPath(base, rest.join('.')) : base;
    }
    return getPath(document, expression.slice(1));
  }
  if (Array.isArray(expression)) return expression.map((item) => evaluate(item, document, vars));
  if (!isPlainObject(expression)) return expression;
  const keys = Object.keys(expression);
  if (keys.length === 1 && keys[0].startsWith('$')) return evaluateOperator(keys[0], expression[keys[0]], document, vars);
  const result = {};
  for (const key of keys) {
    const value = evaluate(expression[key], document, vars);
    if (value !== MISSING) result[key] = value;
  }
  return result;
}

function numberArgs(op, spec, document, vars, count) {
  return args(spec, count).map((item) => {
    const value = evaluate(item, document, vars);
    if (value === MISSING || value === null) return null;
    if (bsonType(value) === 'date' && (op === '$add' || op === '$subtract')) return value;
    if (bsonType(value) !== 'number') throw badValue(`${op} only supports numeric types, not ${bsonType(value)}`);
    return toNumber(value);
  });
}

function evaluateOperator(op, spec, document, vars) {
  const ev = (item) => evaluate(item, document, vars);
  switch (op) {
    case '$literal':
      return spec;
    case '$convert':
      return convert(ev(spec.input), spec.to, spec, document, vars);
    case '$toDouble':
      return convert(ev(args(spec, 1)[0]), 'double', {}, document, vars);
    case '$toInt':
      return convert(ev(args(spec, 1)[0]), 'int', {}, document, vars);
    case '$toLong':
      return convert(ev(args(spec, 1)[0]), 'long', {}, document, vars);
    case '$toDecimal':
      return convert(ev(args(spec, 1)[0]), 'decimal', {}, document, vars);
    case '$toString':
      return convert(ev(args(spec, 1)[0]), 'string', {}, document, vars);
    case '$toDate':
      return convert(ev(args(spec, 1)[0]), 'date', {}, document, vars);
    case '$toBool':
      return convert(ev(args(spec, 1)[0]), 'bool', {}, document, vars);
    case '$toObjectId':
      return convert(ev(args(spec, 1)[0]), 'objectId', {}, document, vars);
    case '$cond': {
      const [condition, then, otherwise] = Array.isArray(spec) ? args(spec, 3) : [spec.if, spec.then, spec.else];
      return isTruthy(ev(condition)) ? ev(then) : ev(otherwise);
    }
    case '$ifNull': {
      const list = args(spec);
      for (let index = 0; index < list.length - 1; index++) {
        const value = ev(list[index]);
        if (value !== MISSING && value !== null) return value;
      }
      return ev(list[list.length - 1]);
    }
    case '$eq':
    case '$ne':
    case '$gt':
    case '$gte':
    case '$lt':
    case '$lte':
    case '$cmp': {
      const [a, b] = args(spec, 2).map(ev);
      const result = exprCompare(a, b);
      return {
        $eq: result === 0, $ne: result !== 0, $gt: result > 0, $gte: result >= 0, $lt: result < 0, $lte: result <= 0, $cmp: Math.sign(result),
      }[op];
    }
    case '$and':
      return args(spec).every((item) => isTruthy(ev(item)));
    case '$or':
      return args(spec).some((item) => isTruthy(ev(item)));
    case '$not':
      return !isTruthy(ev(args(spec, 1)[0]));
    case '$add': {
      const values = numberArgs(op, spec, document, vars);
      if (values.some((value) => value === null)) return null;
      const date = values.find((value) => value instanceof Date);
      const total = values.reduce((sum, value) => sum + (value instanceof Date ? value.getTime() : value), 0);
      return date ? new Date(total) : total;
    }
    case '$subtract': {
      const [a, b] = numberArgs(op, spec, document, vars, 2);
      if (a === null || b === null) return null;
      if (a instanceof Date && b instanceof Date) return a.getTime() - b.getTime();
      if (a instanceof Date) return new Date(a.getTime() - b);
      return a - b;
    }
    case '$multiply': {
      const values = numberArgs(op, spec, document, vars);
      return values.some((value) => value === null) ? null : values.reduce((product, value) => product * value, 1);
    }
    case '$divide': {
      const [a, b] = numberArgs(op, spec, document, vars, 2);
      if (a === null || b === null) return null;
      if (b === 0) throw badValue("can't $divide by zero");
      return a / b;
    }
    case '$mod': {
      const [a, b] = numberArgs(op, spec, document, vars, 2);
      if (a === null || b === null) return null;
      if (b === 0) throw badValue("can't $mod by zero");
      return a % b;
    }
    case '$abs':
    case '$floor':
    case '$ceil':
    case '$trunc': {
      const [value] = numberArgs(op, Array.isArray(spec) ? spec.slice(0, 1) : spec, document, vars, 1);
      if (value === null) return null;
      return { $abs: Math.abs, $floor: Math.floor, $ceil: Math.ceil, $trunc: Math.trunc }[op](value);
    }
    case '$round': {
      const [value, places = 0] = numberArgs(op, spec, document, vars);
      if (value === null) return null;
      const factor = 10 ** places;
      // MongoDB rounds half to even.
      const scaled = value * factor;
      const floor = Math.floor(scaled);
      const diff = scaled - floor;
      let rounded = diff > 0.5 ? floor + 1 : diff < 0.5 ? floor : floor % 2 === 0 ? floor : floor + 1;
      rounded /= factor;
      return rounded;
    }
    case '$concat': {
      const values = args(spec).map(ev);
      if (values.some((value) => value === MISSING || value === null)) return null;
      if (values.some((value) => typeof value !== 'string')) throw badValue('$concat only supports strings');
      return values.join('');
    }
    case '$toLower':
    case '$toUpper': {
      const value = ev(args(spec, 1)[0]);
      if (value === MISSING || value === null) return '';
      const text = typeof value === 'string' ? value : String(convert(value, 'string', {}, document, vars));
      return op === '$toLower' ? text.toLowerCase() : text.toUpperCase();
    }
    case '$strLenCP': {
      const value = ev(args(spec, 1)[0]);
      if (typeof value !== 'string') throw badValue('$strLenCP requires a string argument');
      return Array.from(value).length;
    }
    case '$substrCP': {
      const [value, start, length] = args(spec, 3).map(ev);
      if (value === MISSING || value === null) return '';
      return Array.from(String(value)).slice(toNumber(start), toNumber(start) + toNumber(length)).join('');
    }
    case '$split': {
      const [value, separator] = args(spec, 2).map(ev);
      if (value === MISSING || value === null) return null;
      if (typeof value !== 'string' || typeof separator !== 'string') throw badValue('$split requires strings');
      return value.split(separator);
    }
    case '$size': {
      const value = ev(args(spec, 1)[0]);
      if (!Array.isArray(value)) throw badValue(`The argument to $size must be an array. Type of argument: ${bsonType(value)}`);
      return value.length;
    }
    case '$isArray':
      return Array.isArray(ev(args(spec, 1)[0]));
    case '$in': {
      const [value, array] = args(spec, 2).map(ev);
      if (!Array.isArray(array)) throw badValue("$in requires an array as a second argument");
      return array.some((item) => exprCompare(item, value) === 0);
    }
    case '$arrayElemAt': {
      const [array, index] = args(spec, 2).map(ev);
      if (array === MISSING || array === null) return null;
      if (!Array.isArray(array)) throw badValue("$arrayElemAt's first argument must be an array");
      const position = toNumber(index);
      return position < 0 ? array[array.length + position] : array[position];
    }
    case '$type': {
      const value = ev(args(spec, 1)[0]);
      return value === MISSING ? 'missing' : bsonTypeAlias(value);
    }
    case '$sum':
    case '$avg':
    case '$min':
    case '$max': {
      const list = args(spec);
      const values = list.length === 1 ? [].concat(ev(list[0])) : list.map(ev);
      const accumulator = createAccumulator(op);
      values.forEach((value) => accumulator.add(value));
      return accumulator.result();
    }
    case '$dateToString': {
      const date = ev(spec.date);
      if (date === MISSING || date === null) return spec.onNull !== undefined ? ev(spec.onNull) : null;
      const timezone = spec.timezone !== undefined ? ev(spec.timezone) : undefined;
      const format = spec.format !== undefined ? ev(spec.format) : '%Y-%m-%dT%H:%M:%S.%LZ';
      return formatDate(toDate(date, '$dateToString'), format, timezone);
    }
    case '$year':
    case '$month':
    case '$dayOfMonth':
    case '$hour':
    case '$minute':
    case '$second':
    case '$millisecond':
    case '$dayOfWeek':
    case '$dayOfYear': {
      const input = isPlainObject(spec) && 'date' in spec ? spec : { date: spec };
      const value = ev(input.date);
      if (value === MISSING || value === null) return null;
      const parts = dateParts(toDate(value, op), input.timezone !== undefined ? ev(input.timezone) : undefined);
      return {
        $year: parts.year, $month: parts.month, $dayOfMonth: parts.day, $hour: parts.hour, $minute: parts.minute,
        $second: parts.second, $millisecond: parts.millisecond, $dayOfWeek: parts.weekday + 1, $dayOfYear: parts.dayOfYear,
      }[op];
    }
    default:
      throw new NotSupportedError(`Aggregation expression ${op} is not supported by db-adapter`);
  }
}

const TYPE_CODES = { 1: 'double', 2: 'string', 7: 'objectId', 8: 'bool', 9: 'date', 16: 'int', 18: 'long', 19: 'decimal' };
const NUMBER_PATTERN = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;

function convert(value, to, spec, document, vars) {
  const target = typeof to === 'number' ? TYPE_CODES[to] : isPlainObject(to) ? to.type : to;
  if (value === MISSING || value === null) {
    return spec.onNull !== undefined ? evaluate(spec.onNull, document, vars) : null;
  }
  try {
    return convertValue(value, target);
  } catch (error) {
    if (error.code === 241 && spec.onError !== undefined) return evaluate(spec.onError, document, vars);
    throw error;
  }
}

function convertValue(value, target) {
  const type = bsonType(value);
  const fail = () => conversionError(`Unsupported conversion from ${bsonTypeAlias(value)} to ${target} in $convert with no onError value`);
  switch (target) {
    case 'double':
    case 'decimal':
    case 'int':
    case 'long': {
      let number;
      if (type === 'number') number = toNumber(value);
      else if (type === 'bool') number = value ? 1 : 0;
      else if (type === 'date') number = value.getTime();
      else if (type === 'string') {
        const text = value;
        if (/^[+-]?(infinity|inf)$/i.test(text)) number = text.startsWith('-') ? -Infinity : Infinity;
        else if (/^[+-]?nan$/i.test(text)) number = NaN;
        else if (NUMBER_PATTERN.test(text)) number = Number(text);
        else throw conversionError(`Failed to parse number '${text}' in $convert with no onError value: Did not consume whole string.`);
        if ((target === 'int' || target === 'long') && !/^[+-]?\d+$/.test(text)) {
          throw conversionError(`Failed to parse number '${text}' in $convert with no onError value`);
        }
      } else throw fail();
      if (target === 'int' || target === 'long') {
        if (!Number.isFinite(number)) throw conversionError(`Attempt to convert ${number} to ${target}`);
        number = Math.trunc(number);
        if (target === 'int' && (number > 2147483647 || number < -2147483648)) throw conversionError('Conversion would overflow target type');
        return target === 'long' && !Number.isSafeInteger(number) ? Long.fromNumber(number) : number;
      }
      return target === 'decimal' ? Decimal128.fromString(String(number)) : number;
    }
    case 'string':
      if (type === 'string') return value;
      if (type === 'number') return value._bsontype ? value.toString() : String(value);
      if (type === 'bool') return value ? 'true' : 'false';
      if (type === 'date') return value.toISOString();
      if (type === 'objectId') return value.toHexString();
      throw fail();
    case 'bool':
      if (type === 'bool') return value;
      if (type === 'number') return toNumber(value) !== 0;
      return true;
    case 'date':
      if (type === 'date') return value;
      if (type === 'number') return new Date(toNumber(value));
      if (type === 'objectId') return value.getTimestamp();
      if (type === 'string') {
        const date = new Date(value);
        if (Number.isNaN(date.getTime())) throw conversionError(`Error parsing date string '${value}'`);
        return date;
      }
      throw fail();
    case 'objectId':
      if (type === 'objectId') return value;
      if (type === 'string' && /^[0-9a-fA-F]{24}$/.test(value)) return ObjectId.createFromHexString(value);
      throw conversionError(`Failed to parse objectId '${value}' in $convert with no onError value`);
    default:
      throw new NotSupportedError(`$convert to "${target}" is not supported by db-adapter`);
  }
}

function toDate(value, op) {
  const type = bsonType(value);
  if (type === 'date') return value;
  if (type === 'objectId') return value.getTimestamp();
  if (type === 'timestamp') return new Date(value.high * 1000);
  throw new MongoServerError(`${op} requires a date: can't convert from BSON type ${bsonTypeAlias(value)} to Date`, 16006, 'Location16006');
}

// ---- dates with time zones -------------------------------------------------------------

const formatters = new Map();
const OFFSET_PATTERN = /^([+-])(\d{2}):?(\d{2})?$/;

function dateParts(date, timezone) {
  let shifted = date;
  let offsetMinutes = 0;
  if (timezone !== undefined && timezone !== null && timezone !== 'UTC' && timezone !== 'GMT' && timezone !== 'Z') {
    const offset = OFFSET_PATTERN.exec(String(timezone));
    if (offset) {
      offsetMinutes = (offset[1] === '-' ? -1 : 1) * (Number(offset[2]) * 60 + Number(offset[3] || 0));
    } else {
      let formatter = formatters.get(timezone);
      if (!formatter) {
        try {
          formatter = new Intl.DateTimeFormat('en-US', {
            timeZone: timezone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric',
            hour: 'numeric', minute: 'numeric', second: 'numeric',
          });
        } catch (_) {
          throw new MongoServerError(`unrecognized time zone identifier: "${timezone}"`, 40485, 'Location40485');
        }
        formatters.set(timezone, formatter);
      }
      const parts = {};
      for (const part of formatter.formatToParts(date)) parts[part.type] = Number(part.value);
      const local = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
      offsetMinutes = Math.round((local - Math.floor(date.getTime() / 1000) * 1000) / 60000);
    }
    shifted = new Date(date.getTime() + offsetMinutes * 60000);
  }
  const yearStart = Date.UTC(shifted.getUTCFullYear(), 0, 1);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
    hour: shifted.getUTCHours(),
    minute: shifted.getUTCMinutes(),
    second: shifted.getUTCSeconds(),
    millisecond: shifted.getUTCMilliseconds(),
    weekday: shifted.getUTCDay(),
    dayOfYear: Math.floor((Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate()) - yearStart) / 86400000) + 1,
    offsetMinutes,
  };
}

const FORMAT_CODES = new Set(['Y', 'm', 'd', 'H', 'M', 'S', 'L', 'j', 'w', 'u', 'z', 'Z', '%']);

function checkDateFormat(format) {
  for (let index = 0; index < format.length; index++) {
    if (format[index] !== '%') continue;
    const code = format[index + 1];
    if (!FORMAT_CODES.has(code)) throw new NotSupportedError(`$dateToString format %${code} is not supported by db-adapter`);
    index++;
  }
}

function formatDate(date, format, timezone) {
  if (typeof format !== 'string') throw badValue('$dateToString requires that \'format\' be a string');
  checkDateFormat(format);
  const parts = dateParts(date, timezone);
  const pad = (value, size = 2) => String(value).padStart(size, '0');
  const offset = parts.offsetMinutes;
  return format.replace(/%(.)/g, (_, code) => {
    switch (code) {
      case 'Y':
        return pad(parts.year, 4);
      case 'm':
        return pad(parts.month);
      case 'd':
        return pad(parts.day);
      case 'H':
        return pad(parts.hour);
      case 'M':
        return pad(parts.minute);
      case 'S':
        return pad(parts.second);
      case 'L':
        return pad(parts.millisecond, 3);
      case 'j':
        return pad(parts.dayOfYear, 3);
      case 'w':
        return String(parts.weekday + 1);
      case 'u':
        return String(parts.weekday === 0 ? 7 : parts.weekday);
      case 'z':
        return `${offset < 0 ? '-' : '+'}${pad(Math.floor(Math.abs(offset) / 60))}${pad(Math.abs(offset) % 60)}`;
      case 'Z':
        return String(offset);
      default:
        return '%';
    }
  });
}

// ---- accumulators -------------------------------------------------------------------------

const ACCUMULATORS = new Set(['$sum', '$avg', '$min', '$max', '$first', '$last', '$push', '$addToSet', '$count']);

function createAccumulator(op) {
  switch (op) {
    case '$sum': {
      let total = 0;
      return { add: (value) => { if (bsonType(value) === 'number' && value !== MISSING) total += toNumber(value); }, result: () => total };
    }
    case '$avg': {
      let total = 0;
      let count = 0;
      return {
        add: (value) => {
          if (value !== MISSING && value !== null && bsonType(value) === 'number') {
            total += toNumber(value);
            count++;
          }
        },
        result: () => (count ? total / count : null),
      };
    }
    case '$min':
    case '$max': {
      let best = MISSING;
      return {
        add: (value) => {
          if (value === MISSING || value === null) return;
          if (best === MISSING || (op === '$min' ? compareValues(value, best) < 0 : compareValues(value, best) > 0)) best = value;
        },
        result: () => (best === MISSING ? null : best),
      };
    }
    case '$first': {
      let seen = false;
      let first = null;
      return { add: (value) => { if (!seen) { seen = true; first = value === MISSING ? null : value; } }, result: () => first };
    }
    case '$last': {
      let last = null;
      return { add: (value) => { last = value === MISSING ? null : value; }, result: () => last };
    }
    case '$push': {
      const values = [];
      return { add: (value) => { if (value !== MISSING) values.push(value); }, result: () => values };
    }
    case '$addToSet': {
      const values = [];
      return {
        add: (value) => { if (value !== MISSING && !values.some((item) => valuesEqual(item, value))) values.push(value); },
        result: () => values,
      };
    }
    default:
      throw new NotSupportedError(`Accumulator ${op} is not supported by db-adapter`);
  }
}

// ---- stages ---------------------------------------------------------------------------------

function compileGroup(spec) {
  if (!isPlainObject(spec) || !('_id' in spec)) throw badValue("a group specification must include an _id");
  checkExpression(spec._id);
  const fields = Object.keys(spec).filter((key) => key !== '_id').map((name) => {
    if (name.includes('.')) throw badValue(`The field name '${name}' cannot contain '.'`);
    const accumulator = spec[name];
    const keys = isPlainObject(accumulator) ? Object.keys(accumulator) : [];
    if (keys.length !== 1 || !ACCUMULATORS.has(keys[0])) {
      if (keys.length === 1 && keys[0].startsWith('$')) {
        throw new NotSupportedError(`Accumulator ${keys[0]} is not supported by db-adapter`);
      }
      throw badValue(`The field '${name}' must be an accumulator object`);
    }
    const op = keys[0];
    if (op !== '$count') checkExpression(accumulator[op]);
    return { name, op: op === '$count' ? '$sum' : op, expression: op === '$count' ? 1 : accumulator[op] };
  });
  return { id: spec._id, fields };
}

/** $project / $addFields specification -> function(document) -> document. */
function compileProject(spec, stage) {
  if (!isPlainObject(spec) || Object.keys(spec).length === 0) throw badValue(`${stage} specification must be a non-empty object`);
  if (stage === '$addFields' || stage === '$set') {
    const entries = flattenComputed(spec);
    entries.forEach(([, expression]) => checkExpression(expression));
    return (document, vars) => {
      const result = cloneValue(document);
      for (const [path, expression] of entries) {
        const value = evaluate(expression, document, vars);
        if (value === MISSING) continue;
        setPath(result, path, value);
      }
      return result;
    };
  }

  const flat = flattenComputed(spec);
  const includes = [];
  const excludes = [];
  const computed = [];
  let idSetting;
  for (const [path, value] of flat) {
    const flag = typeof value === 'boolean' || bsonType(value) === 'number' ? (typeof value === 'boolean' ? value : toNumber(value) !== 0) : undefined;
    if (path === '_id' && flag !== undefined) {
      idSetting = flag;
      continue;
    }
    if (flag === true) includes.push(path);
    else if (flag === false) excludes.push(path);
    else {
      checkExpression(value);
      computed.push([path, value]);
    }
  }
  if (excludes.length && (includes.length || computed.length)) {
    throw new MongoServerError(`Invalid $project :: caused by :: Cannot do exclusion on field ${excludes[0]} in inclusion projection`, 31254, 'Location31254');
  }
  // { _id: 0 } alone is an exclusion; { _id: 1 } alone keeps only _id.
  if (excludes.length || (!includes.length && !computed.length && idSetting === false)) {
    const projectionSpec = {};
    excludes.forEach((path) => { projectionSpec[path] = 0; });
    if (idSetting === false) projectionSpec._id = 0;
    const project = compileProjection(projectionSpec);
    return (document) => (project ? project(document) : cloneValue(document));
  }
  const inclusionSpec = {};
  includes.forEach((path) => { inclusionSpec[path] = 1; });
  inclusionSpec._id = idSetting === false ? 0 : 1;
  // Included fields keep the input order; computed fields are added after them in
  // specification order (or replace a field of the same name in place).
  const project = includes.length === 0 && idSetting === false ? () => ({}) : compileProjection(inclusionSpec);
  return (document, vars) => {
    const result = project(document);
    for (const [path, expression] of computed) {
      const value = evaluate(expression, document, vars);
      if (value === MISSING) continue;
      setPath(result, path, value);
    }
    return result;
  };
}

// { a: { b: 1, c: '$x' } } -> [['a.b', 1], ['a.c', '$x']] (operator objects are kept whole).
function flattenComputed(spec, prefix = '', out = []) {
  for (const key of Object.keys(spec)) {
    const value = spec[key];
    const path = prefix ? `${prefix}.${key}` : key;
    if (isPlainObject(value) && Object.keys(value).length > 0 && !Object.keys(value)[0].startsWith('$')) {
      flattenComputed(value, path, out);
    } else out.push([path, value]);
  }
  return out;
}

function compileUnwind(spec) {
  const options = typeof spec === 'string' ? { path: spec } : spec;
  if (!isPlainObject(options) || typeof options.path !== 'string' || !options.path.startsWith('$')) {
    throw badValue("$unwind requires a path starting with '$'");
  }
  const path = options.path.slice(1);
  splitPath(path);
  return { path, includeArrayIndex: options.includeArrayIndex, preserve: Boolean(options.preserveNullAndEmptyArrays) };
}

const SUPPORTED_STAGES = new Set([
  '$match', '$project', '$addFields', '$set', '$unset', '$sort', '$skip', '$limit', '$count', '$group', '$unwind',
  '$replaceRoot', '$replaceWith',
]);

/** Validates and compiles every stage; throws before any document is read. */
function compilePipeline(pipeline) {
  if (!Array.isArray(pipeline)) throw badValue('pipeline must be an array');
  return pipeline.map((stage) => {
    if (!isPlainObject(stage) || Object.keys(stage).length !== 1) {
      throw badValue('A pipeline stage specification object must contain exactly one field.');
    }
    const name = Object.keys(stage)[0];
    const spec = stage[name];
    if (!SUPPORTED_STAGES.has(name)) {
      throw new NotSupportedError(`Aggregation stage ${name} is not supported by db-adapter`);
    }
    switch (name) {
      case '$match':
        return { name, spec, match: compileFilter(spec) };
      case '$project':
      case '$addFields':
      case '$set':
        return { name, spec, project: compileProject(spec, name) };
      case '$unset': {
        const paths = Array.isArray(spec) ? spec : [spec];
        if (!paths.every((item) => typeof item === 'string')) throw badValue('$unset specification must be a string or an array of strings');
        const project = compileProjection(Object.fromEntries(paths.map((path) => [path, 0])));
        return { name, spec, project: (document) => project(document) };
      }
      case '$sort': {
        const fields = normalizeSort(spec);
        if (!fields.length) throw badValue('$sort stage must have at least one sort key');
        return { name, spec, fields };
      }
      case '$skip':
      case '$limit': {
        const value = toNumber(spec);
        if (!Number.isInteger(value) || value < 0 || (name === '$limit' && value === 0)) {
          throw badValue(`invalid argument to ${name} stage: ${JSON.stringify(spec)}`);
        }
        return { name, spec, value };
      }
      case '$count':
        if (typeof spec !== 'string' || !spec || spec.startsWith('$') || spec.includes('.')) throw badValue('the count field must be a non-empty string');
        return { name, spec };
      case '$group':
        return { name, spec, group: compileGroup(spec) };
      case '$unwind':
        return { name, spec, unwind: compileUnwind(spec) };
      case '$replaceRoot':
      case '$replaceWith': {
        const expression = name === '$replaceRoot' ? spec && spec.newRoot : spec;
        checkExpression(expression);
        return { name: '$replaceWith', spec, expression };
      }
      default:
        throw new NotSupportedError(`Aggregation stage ${name} is not supported by db-adapter`);
    }
  });
}

/**
 * Runs compiled stages over an async iterable of documents.
 * options: { maxSortDocs, maxGroups, checkTime() }
 */
function runStages(source, stages, options) {
  let iterable = source;
  for (let index = 0; index < stages.length; index++) {
    const stage = stages[index];
    // $sort followed by $limit (and $skip) keeps only the top documents.
    if (stage.name === '$sort') {
      let keep = Infinity;
      let lookahead = index + 1;
      let skip = 0;
      while (lookahead < stages.length && (stages[lookahead].name === '$skip' || stages[lookahead].name === '$limit')) {
        if (stages[lookahead].name === '$skip') skip += stages[lookahead].value;
        else {
          keep = Math.min(keep, skip + stages[lookahead].value);
          break;
        }
        lookahead++;
      }
      iterable = sortStage(iterable, stage.fields, keep, options);
      continue;
    }
    iterable = applyStage(iterable, stage, options);
  }
  return iterable;
}

async function* sortStage(iterable, fields, keep, options) {
  const sorted = await sortIterable(iterable, fields, { keep, maxDocs: options.maxSortDocs });
  yield* sorted;
}

async function* applyStage(iterable, stage, options) {
  const vars = { now: options.now || new Date() };
  switch (stage.name) {
    case '$match':
      for await (const document of iterable) if (stage.match(document)) yield document;
      return;
    case '$project':
    case '$addFields':
    case '$set':
    case '$unset':
      for await (const document of iterable) yield stage.project(document, vars);
      return;
    case '$replaceWith':
      for await (const document of iterable) {
        const root = evaluate(stage.expression, document, vars);
        if (!isPlainObject(root)) {
          throw new MongoServerError(`'newRoot' expression must evaluate to an object, but resulting value was: ${JSON.stringify(root)}`, 40228, 'Location40228');
        }
        yield root;
      }
      return;
    case '$skip': {
      let skipped = 0;
      for await (const document of iterable) {
        if (skipped < stage.value) {
          skipped++;
          continue;
        }
        yield document;
      }
      return;
    }
    case '$limit': {
      if (stage.value <= 0) return;
      let count = 0;
      for await (const document of iterable) {
        yield document;
        if (++count >= stage.value) return;
      }
      return;
    }
    case '$count': {
      let count = 0;
      // eslint-disable-next-line no-unused-vars
      for await (const _ of iterable) count++;
      if (count > 0) yield { [stage.spec]: count };
      return;
    }
    case '$unwind': {
      const { path, includeArrayIndex, preserve } = stage.unwind;
      for await (const document of iterable) {
        const value = getPath(document, path);
        if (Array.isArray(value) && value.length > 0) {
          for (let index = 0; index < value.length; index++) {
            const copy = cloneValue(document);
            setPath(copy, path, cloneValue(value[index]));
            if (includeArrayIndex) setPath(copy, includeArrayIndex, index);
            yield copy;
          }
        } else if (value !== MISSING && value !== null && !Array.isArray(value)) {
          const copy = cloneValue(document);
          if (includeArrayIndex) setPath(copy, includeArrayIndex, null);
          yield copy;
        } else if (preserve) {
          const copy = cloneValue(document);
          // An empty array is removed from the output; null / missing stay as they are.
          if (Array.isArray(value)) unsetPath(copy, path);
          if (includeArrayIndex) setPath(copy, includeArrayIndex, null);
          yield copy;
        }
      }
      return;
    }
    case '$group': {
      const { id, fields } = stage.group;
      const groups = new Map();
      for await (const document of iterable) {
        let key = evaluate(id, document, vars);
        if (key === MISSING) key = null;
        const mapKey = serialize({ k: key });
        let group = groups.get(mapKey);
        if (!group) {
          if (groups.size >= options.maxGroups) {
            throw new MongoServerError(`$group exceeded the limit of ${options.maxGroups} groups (DB_MAX_GROUPS)`, 292, 'QueryExceededMemoryLimitNoDiskUseAllowed');
          }
          group = { key, accumulators: fields.map((field) => createAccumulator(field.op)) };
          groups.set(mapKey, group);
        }
        fields.forEach((field, index) => group.accumulators[index].add(evaluate(field.expression, document, vars)));
      }
      for (const group of groups.values()) {
        const output = { _id: group.key };
        fields.forEach((field, index) => { output[field.name] = group.accumulators[index].result(); });
        yield output;
      }
      return;
    }
    default:
      throw new NotSupportedError(`Aggregation stage ${stage.name} is not supported by db-adapter`);
  }
}

module.exports = { compilePipeline, runStages, evaluate, checkExpression, formatDate };
