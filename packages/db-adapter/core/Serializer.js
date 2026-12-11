'use strict';

const { ObjectId, Binary, Long, Decimal128, Timestamp, BSONRegExp, MinKey, MaxKey, bsonType } = require('./types');

/**
 * Document <-> JSON text, format version 1.
 *
 * Plain JSON values are stored as JSON (so SQLite JSON1 can query them). BSON values are
 * stored as one-key tagged objects:
 *   ObjectId   {"$oid": "<24 hex>"}
 *   Date       {"$date": <milliseconds, number>}       (numeric: comparable in SQL)
 *   Binary     {"$binary": "<base64>", "$type": <subtype>}   (Buffer / Uint8Array too)
 *   RegExp     {"$regex": "<source>", "$options": "<flags>"}
 *   Long       {"$numberLong": "<decimal string>"}     (only when not a safe JS integer)
 *   Decimal128 {"$numberDecimal": "<string>"}
 *   NaN / ±Inf {"$numberDouble": "NaN" | "Infinity" | "-Infinity"}
 *   Timestamp  {"$timestamp": {"t": <seconds>, "i": <increment>}}
 *   MinKey     {"$minKey": 1}, MaxKey {"$maxKey": 1}
 * undefined is stored as null (as the MongoDB driver does with ignoreUndefined: false).
 * Field names beginning with "$" are not allowed in stored documents.
 */
const FORMAT_VERSION = 1;

function encodeValue(value, path) {
  if (value === undefined || value === null) return null;
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return value;
    case 'number':
      return Number.isFinite(value) ? value : { $numberDouble: String(value) };
    case 'bigint':
      return Number.isSafeInteger(Number(value)) ? Number(value) : { $numberLong: value.toString() };
    case 'function':
    case 'symbol':
      return null;
    default:
      break;
  }
  if (Array.isArray(value)) return value.map((item, index) => encodeValue(item, `${path}.${index}`));
  if (value instanceof Date) {
    const time = value.getTime();
    return { $date: Number.isNaN(time) ? null : time };
  }
  if (value instanceof RegExp) return { $regex: value.source, $options: value.flags };
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    return { $binary: Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('base64'), $type: 0 };
  }
  switch (value._bsontype) {
    case 'ObjectId':
    case 'ObjectID':
      return { $oid: value.toHexString() };
    case 'Binary':
      return { $binary: Buffer.from(value.buffer.subarray(0, value.position)).toString('base64'), $type: value.sub_type };
    case 'Long': {
      const number = value.toNumber();
      return Number.isSafeInteger(number) ? number : { $numberLong: value.toString() };
    }
    case 'Decimal128':
      return { $numberDecimal: value.toString() };
    case 'Double':
    case 'Int32':
      return encodeValue(value.valueOf(), path);
    case 'Timestamp':
      return { $timestamp: { t: value.high >>> 0, i: value.low >>> 0 } };
    case 'BSONRegExp':
      return { $regex: value.pattern, $options: value.options };
    case 'MinKey':
      return { $minKey: 1 };
    case 'MaxKey':
      return { $maxKey: 1 };
    case 'Code':
    case 'DBRef':
    case 'BSONSymbol':
      throw new TypeError(`BSON type ${value._bsontype} is not supported by db-adapter (field "${path}")`);
    default:
      break;
  }
  if (typeof value.toBSON === 'function') return encodeValue(value.toBSON(), path);
  const result = {};
  for (const key of Object.keys(value)) {
    const item = value[key];
    if (key.startsWith('$')) {
      throw new TypeError(`Field names beginning with "$" are not allowed: "${path ? `${path}.` : ''}${key}"`);
    }
    if (item === undefined) {
      result[key] = null;
      continue;
    }
    result[key] = encodeValue(item, path ? `${path}.${key}` : key);
  }
  return result;
}

function decodeTagged(value) {
  const keys = Object.keys(value);
  if (keys.length === 0 || keys.length > 2 || !keys[0].startsWith('$')) return undefined;
  if (keys.length === 1) {
    switch (keys[0]) {
      case '$oid':
        return ObjectId.createFromHexString(value.$oid);
      case '$date':
        return new Date(value.$date === null ? NaN : value.$date);
      case '$numberLong': {
        const long = Long.fromString(value.$numberLong);
        const number = long.toNumber();
        // promoteLongs (driver default): a Long that fits in a double is returned as a number.
        return Number.isSafeInteger(number) ? number : long;
      }
      case '$numberDecimal':
        return Decimal128.fromString(value.$numberDecimal);
      case '$numberDouble':
        return Number(value.$numberDouble);
      case '$timestamp':
        return new Timestamp({ t: value.$timestamp.t, i: value.$timestamp.i });
      case '$minKey':
        return new MinKey();
      case '$maxKey':
        return new MaxKey();
      default:
        return undefined;
    }
  }
  if (value.$binary !== undefined && value.$type !== undefined) {
    return new Binary(Buffer.from(value.$binary, 'base64'), value.$type);
  }
  if (value.$regex !== undefined && value.$options !== undefined) {
    return new BSONRegExp(value.$regex, value.$options);
  }
  return undefined;
}

function decodeValue(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(decodeValue);
  const tagged = decodeTagged(value);
  if (tagged !== undefined) return tagged;
  const result = {};
  for (const key of Object.keys(value)) result[key] = decodeValue(value[key]);
  return result;
}

function serialize(document) {
  return JSON.stringify(encodeValue(document, ''));
}

function deserialize(text) {
  return decodeValue(JSON.parse(text));
}

/**
 * Canonical storage key of an _id value. Equal _id values (in MongoDB terms) give the
 * same key: 1, 1.0 and Long(1) are the same _id.
 */
function idKey(id) {
  switch (bsonType(id)) {
    case 'objectId':
      return `o${id.toHexString()}`;
    case 'string':
      return `s${id}`;
    case 'number': {
      const number = typeof id === 'number' ? id : Number(id.toString());
      return `n${Object.is(number, -0) ? 0 : number}`;
    }
    case 'date':
      return `d${id.getTime()}`;
    case 'bool':
      return `b${id ? 1 : 0}`;
    case 'null':
      return 'z';
    case 'array':
      throw new TypeError('The _id field cannot be an array');
    case 'regex':
      throw new TypeError('The _id field cannot be a regular expression');
    default:
      return `j${serialize(id)}`;
  }
}

module.exports = { FORMAT_VERSION, encodeValue, decodeValue, serialize, deserialize, idKey };
