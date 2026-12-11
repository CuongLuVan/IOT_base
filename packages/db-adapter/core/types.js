'use strict';

const { ObjectId, Binary, Long, Decimal128, Timestamp, Double, Int32, BSONRegExp, MinKey, MaxKey } = require('./bson');

/**
 * BSON type helpers. Comparison order (MongoDB "BSON comparison order"):
 *   MinKey < null (and missing) < numbers < string < object < array < binData
 *   < ObjectId < boolean < Date < Timestamp < RegExp < MaxKey
 */
const RANK = Object.freeze({
  minKey: 0,
  null: 1,
  number: 2,
  string: 3,
  object: 4,
  array: 5,
  binData: 6,
  objectId: 7,
  bool: 8,
  date: 9,
  timestamp: 10,
  regex: 11,
  maxKey: 12,
});

function bsonType(value) {
  if (value === undefined || value === null) return 'null';
  switch (typeof value) {
    case 'number':
    case 'bigint':
      return 'number';
    case 'string':
      return 'string';
    case 'boolean':
      return 'bool';
    case 'function':
    case 'symbol':
      return 'null';
    default:
      break;
  }
  if (Array.isArray(value)) return 'array';
  if (value instanceof Date) return 'date';
  if (value instanceof RegExp) return 'regex';
  const kind = value._bsontype;
  if (kind) {
    switch (kind) {
      case 'ObjectId':
      case 'ObjectID':
        return 'objectId';
      case 'Long':
      case 'Decimal128':
      case 'Double':
      case 'Int32':
        return 'number';
      case 'Binary':
        return 'binData';
      case 'Timestamp':
        return 'timestamp';
      case 'BSONRegExp':
        return 'regex';
      case 'MinKey':
        return 'minKey';
      case 'MaxKey':
        return 'maxKey';
      default:
        return 'object';
    }
  }
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return 'binData';
  return 'object';
}

// Detailed $type alias ("double", "int", "long", "decimal").
function bsonTypeAlias(value) {
  const type = bsonType(value);
  if (type !== 'number') return type;
  if (typeof value === 'number') return Number.isInteger(value) && Math.abs(value) <= 2147483647 ? 'int' : 'double';
  if (typeof value === 'bigint') return 'long';
  switch (value._bsontype) {
    case 'Long':
      return 'long';
    case 'Decimal128':
      return 'decimal';
    case 'Int32':
      return 'int';
    default:
      return 'double';
  }
}

function isPlainObject(value) {
  return bsonType(value) === 'object';
}

function toNumber(value) {
  if (typeof value === 'number') return value;
  if (typeof value === 'bigint') return Number(value);
  switch (value && value._bsontype) {
    case 'Long':
      return value.toNumber();
    case 'Decimal128':
      return Number(value.toString());
    case 'Double':
    case 'Int32':
      return value.valueOf();
    default:
      return NaN;
  }
}

function bytesOf(value) {
  if (value && value._bsontype === 'Binary') return { sub: value.sub_type, bytes: Buffer.from(value.buffer.subarray(0, value.position)) };
  return { sub: 0, bytes: Buffer.from(value.buffer ? value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength) : value) };
}

function oidHex(value) {
  return typeof value.toHexString === 'function' ? value.toHexString() : String(value);
}

function compareStrings(a, b) {
  if (a === b) return 0;
  // MongoDB compares strings by their UTF-8 bytes (simple binary collation).
  // For BMP text UTF-16 order equals UTF-8 order except for surrogate pairs.
  if (/[\uD800-\uDFFF]/.test(a) || /[\uD800-\uDFFF]/.test(b)) return Buffer.compare(Buffer.from(a), Buffer.from(b));
  return a < b ? -1 : 1;
}

function sign(number) {
  return number < 0 ? -1 : number > 0 ? 1 : 0;
}

function compareNumbers(a, b) {
  const x = toNumber(a);
  const y = toNumber(b);
  // NaN is the smallest number in MongoDB.
  if (Number.isNaN(x)) return Number.isNaN(y) ? 0 : -1;
  if (Number.isNaN(y)) return 1;
  return sign(x - y) || (x === y ? 0 : x < y ? -1 : 1);
}

/** Total order of two BSON values (used by sort, $min/$max, range operators). */
function compareValues(a, b) {
  const ta = bsonType(a);
  const tb = bsonType(b);
  if (ta !== tb) return sign(RANK[ta] - RANK[tb]);
  switch (ta) {
    case 'null':
    case 'minKey':
    case 'maxKey':
      return 0;
    case 'number':
      return compareNumbers(a, b);
    case 'string':
      return compareStrings(a, b);
    case 'bool':
      return a === b ? 0 : a ? 1 : -1;
    case 'date':
      return sign(a.getTime() - b.getTime());
    case 'objectId':
      return compareStrings(oidHex(a), oidHex(b));
    case 'timestamp':
      return a.compare ? a.compare(b) : sign(Number(a) - Number(b));
    case 'binData': {
      const x = bytesOf(a);
      const y = bytesOf(b);
      return sign(x.bytes.length - y.bytes.length) || sign(x.sub - y.sub) || Buffer.compare(x.bytes, y.bytes);
    }
    case 'regex': {
      const x = regexParts(a);
      const y = regexParts(b);
      return compareStrings(x.source, y.source) || compareStrings(x.flags, y.flags);
    }
    case 'array': {
      const length = Math.min(a.length, b.length);
      for (let index = 0; index < length; index++) {
        const result = compareValues(a[index], b[index]);
        if (result) return result;
      }
      return sign(a.length - b.length);
    }
    case 'object': {
      const ka = Object.keys(a).filter((key) => a[key] !== undefined);
      const kb = Object.keys(b).filter((key) => b[key] !== undefined);
      const length = Math.min(ka.length, kb.length);
      for (let index = 0; index < length; index++) {
        const typeResult = sign(RANK[bsonType(a[ka[index]])] - RANK[bsonType(b[kb[index]])]);
        if (typeResult) return typeResult;
        const keyResult = compareStrings(ka[index], kb[index]);
        if (keyResult) return keyResult;
        const valueResult = compareValues(a[ka[index]], b[kb[index]]);
        if (valueResult) return valueResult;
      }
      return sign(ka.length - kb.length);
    }
    default:
      return 0;
  }
}

function regexParts(value) {
  if (value instanceof RegExp) return { source: value.source, flags: value.flags };
  return { source: value.pattern, flags: value.options || '' };
}

/** BSON equality (numbers of different BSON types are equal when the values are). */
function valuesEqual(a, b) {
  const ta = bsonType(a);
  if (ta !== bsonType(b)) return false;
  return compareValues(a, b) === 0;
}

function toRegExp(value) {
  if (value instanceof RegExp) return value;
  if (value && value._bsontype === 'BSONRegExp') return new RegExp(value.pattern, (value.options || '').replace(/[^imsu]/g, ''));
  return null;
}

/** Deep clone keeping BSON values (ObjectId, Date, Binary...) as such. */
function cloneValue(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(cloneValue);
  if (value instanceof Date) return new Date(value.getTime());
  if (value._bsontype || Buffer.isBuffer(value) || value instanceof Uint8Array || value instanceof RegExp) return value;
  const result = {};
  for (const key of Object.keys(value)) result[key] = cloneValue(value[key]);
  return result;
}

module.exports = {
  RANK,
  bsonType,
  bsonTypeAlias,
  isPlainObject,
  toNumber,
  compareValues,
  compareStrings,
  valuesEqual,
  toRegExp,
  cloneValue,
  oidHex,
  ObjectId,
  Binary,
  Long,
  Decimal128,
  Timestamp,
  Double,
  Int32,
  BSONRegExp,
  MinKey,
  MaxKey,
};
