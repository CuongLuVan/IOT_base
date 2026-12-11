'use strict';

const {
  bsonType, isPlainObject, compareValues, valuesEqual, cloneValue, toNumber, Long, Decimal128, Timestamp,
} = require('./types');
const { splitPath, setPath, unsetPath, locate } = require('./paths');
const { compileFilter, isOperatorObject } = require('./QueryMatcher');
const { serialize } = require('./Serializer');
const { MongoServerError, MongoInvalidArgumentError, NotSupportedError, badValue } = require('../errors');
const { normalizeSort, sortKeys, compareKeys } = require('./sort');

const SUPPORTED = new Set([
  '$set', '$unset', '$inc', '$mul', '$min', '$max', '$rename', '$currentDate', '$setOnInsert',
  '$push', '$addToSet', '$pop', '$pull', '$pullAll',
]);

function failed(message, code = 14, codeName = 'TypeMismatch') {
  return new MongoServerError(message, code, codeName);
}

function isUpdateDocument(update) {
  if (Array.isArray(update)) return true;
  if (!isPlainObject(update)) return false;
  const keys = Object.keys(update);
  return keys.length > 0 && keys[0].startsWith('$');
}

/** Throws like the driver when an update document is empty or a replacement. */
function validateUpdate(update) {
  if (Array.isArray(update)) {
    throw new NotSupportedError('Aggregation pipeline updates are not supported by db-adapter');
  }
  if (!isPlainObject(update) || Object.keys(update).length === 0) {
    throw new MongoInvalidArgumentError('Update document requires atomic operators');
  }
  const keys = Object.keys(update);
  if (!keys[0].startsWith('$')) throw new MongoInvalidArgumentError('Update document requires atomic operators');
  const touched = [];
  for (const op of keys) {
    if (!op.startsWith('$')) throw badValue(`The dollar ($) prefixed field '${op}' ... unknown modifier`);
    if (op === '$bit') throw new NotSupportedError('Update operator $bit is not supported by db-adapter');
    if (!SUPPORTED.has(op)) throw failed(`Unknown modifier: ${op}. Expected a valid update modifier or pipeline-style update specified as an array`, 9, 'FailedToParse');
    const fields = update[op];
    if (!isPlainObject(fields)) throw failed(`Modifiers operate on fields but we found type ${bsonType(fields)} instead.`, 9, 'FailedToParse');
    for (const path of Object.keys(fields)) {
      if (/(^|\.)\$(\[[^\]]*\])?(\.|$)/.test(path)) {
        throw new NotSupportedError(`Positional update operators ("${path}") are not supported by db-adapter`);
      }
      splitPath(path);
      const paths = op === '$rename' ? [path, String(fields[path])] : [path];
      for (const item of paths) {
        const conflict = touched.find((other) => other === item || other.startsWith(`${item}.`) || item.startsWith(`${other}.`));
        if (conflict) {
          throw failed(`Updating the path '${item}' would create a conflict at '${conflict}'`, 40, 'ConflictingUpdateOperators');
        }
        touched.push(item);
      }
    }
  }
}

function current(document, path) {
  const found = locate(document, path);
  if (!found) return undefined;
  return Array.isArray(found.target) ? found.target[Number(found.key)] : found.target[found.key];
}

function numericResult(op, a, b) {
  const both = [a, b];
  if (both.some((value) => value && value._bsontype === 'Decimal128')) {
    const x = Number(toNumber(a));
    const y = Number(toNumber(b));
    return Decimal128.fromString(String(op === '$inc' ? x + y : x * y));
  }
  if (both.some((value) => value && value._bsontype === 'Long')) {
    const x = Long.fromValue(typeof a === 'number' ? Math.trunc(a) : a);
    const y = typeof b === 'number' ? Long.fromNumber(Math.trunc(b)) : Long.fromValue(b);
    if (both.some((value) => typeof value === 'number' && !Number.isInteger(value))) {
      return op === '$inc' ? toNumber(a) + toNumber(b) : toNumber(a) * toNumber(b);
    }
    return op === '$inc' ? x.add(y) : x.multiply(y);
  }
  const x = toNumber(a);
  const y = toNumber(b);
  return op === '$inc' ? x + y : x * y;
}

function checkId(document, path, value) {
  if (path === '_id' || path.startsWith('_id.')) {
    const before = current(document, path);
    if (!valuesEqual(before, value)) {
      throw failed("Performing an update on the path '_id' would modify the immutable field '_id'", 66, 'ImmutableField');
    }
  }
}

function pullPredicate(condition) {
  if (isOperatorObject(condition)) {
    const match = compileFilter({ v: condition });
    return (element) => match({ v: element });
  }
  if (isPlainObject(condition)) {
    const match = compileFilter(condition);
    return (element) => isPlainObject(element) && match(element);
  }
  return (element) => valuesEqual(element, condition);
}

// The array at path, undefined when the field is missing; any other type is an error.
function readArray(document, path, op) {
  const value = current(document, path);
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    throw failed(`Cannot apply ${op} to a non-array value: the field '${path}' is of type ${bsonType(value)}`, 2, 'BadValue');
  }
  return value;
}

/**
 * Applies an update document to a copy of `document`.
 * Returns { document, modified }.
 */
/**
 * MongoDB (>= 5.0) merges every operator of an update into one tree of field paths and
 * applies it in lexicographic order of the field names, level by level; $rename is placed
 * at its destination. New fields therefore appear in that order, whatever the order of
 * the operators in the update. (Paths of two operators never overlap: validateUpdate.)
 */
function orderedModifications(update) {
  const entries = [];
  for (const op of Object.keys(update)) {
    for (const path of Object.keys(update[op])) {
      const operand = update[op][path];
      const key = op === '$rename' && typeof operand === 'string' ? operand : path;
      entries.push({ op, path, operand, parts: key.split('.') });
    }
  }
  return entries.sort((left, right) => {
    const length = Math.min(left.parts.length, right.parts.length);
    for (let index = 0; index < length; index++) {
      const order = compareFieldNames(left.parts[index], right.parts[index]);
      if (order) return order;
    }
    return left.parts.length - right.parts.length;
  });
}

/** Byte order of the UTF-8 encodings, like the server. */
function compareFieldNames(left, right) {
  if (left === right) return 0;
  return Buffer.compare(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8'));
}

function applyUpdate(document, update, { isInsert = false, now = new Date() } = {}) {
  validateUpdate(update);
  const result = cloneValue(document);
  for (const { op, path, operand } of orderedModifications(update)) {
    switch (op) {
      case '$set':
        checkId(result, path, operand);
        setPath(result, path, cloneValue(operand));
        break;
      case '$setOnInsert':
        if (isInsert) setPath(result, path, cloneValue(operand));
        break;
      case '$unset':
        if (path === '_id') throw failed("Performing an update on the path '_id' would modify the immutable field '_id'", 66, 'ImmutableField');
        unsetPath(result, path);
        break;
      case '$inc':
      case '$mul': {
        if (bsonType(operand) !== 'number') throw failed(`Cannot ${op === '$inc' ? 'increment' : 'multiply'} with non-numeric argument: {${path}: ${JSON.stringify(operand)}}`);
        const before = current(result, path);
        if (before === undefined) {
          setPath(result, path, op === '$inc' ? cloneValue(operand) : numericResult('$mul', 0, operand));
        } else {
          if (bsonType(before) !== 'number') {
            throw failed(`Cannot apply ${op} to a value of non-numeric type. {_id: ...} has the field '${path}' of non-numeric type ${bsonType(before)}`);
          }
          checkId(result, path, numericResult(op, before, operand));
          setPath(result, path, numericResult(op, before, operand));
        }
        break;
      }
      case '$min':
      case '$max': {
        const before = current(result, path);
        const order = before === undefined ? null : compareValues(operand, before);
        if (before === undefined || (op === '$min' ? order < 0 : order > 0)) setPath(result, path, cloneValue(operand));
        break;
      }
      case '$rename': {
        if (typeof operand !== 'string') throw badValue(`The 'to' field for $rename must be a string: ${path}: ${operand}`);
        if (path === operand) throw badValue(`The source and target field for $rename must differ: ${path}: "${operand}"`);
        const before = current(result, path);
        if (before !== undefined) {
          unsetPath(result, path);
          setPath(result, operand, before);
        }
        break;
      }
      case '$currentDate': {
        const kind = operand === true ? 'date' : isPlainObject(operand) ? operand.$type : undefined;
        if (kind === 'date') setPath(result, path, new Date(now.getTime()));
        else if (kind === 'timestamp') setPath(result, path, new Timestamp({ t: Math.floor(now.getTime() / 1000), i: 1 }));
        else throw badValue(`${path} is not valid type for $currentDate. Please use a boolean ('true') or a $type expression ({$type: 'timestamp/date'}).`);
        break;
      }
      case '$push':
      case '$addToSet': {
        const each = isPlainObject(operand) && '$each' in operand;
        const items = each ? operand.$each : [operand];
        if (!Array.isArray(items)) throw badValue(`The argument to $each in ${op} must be an array but it was of type ${bsonType(items)}`);
        const array = readArray(result, path, op);
        const target = array ? array.slice() : [];
        if (op === '$addToSet') {
          if (each && Object.keys(operand).length > 1) throw badValue('$addToSet only supports $each');
          for (const item of items) {
            if (!target.some((existing) => valuesEqual(existing, item))) target.push(cloneValue(item));
          }
        } else {
          const position = each && operand.$position !== undefined ? toNumber(operand.$position) : undefined;
          const copies = items.map(cloneValue);
          if (position === undefined) target.push(...copies);
          else {
            const at = position < 0 ? Math.max(target.length + position, 0) : Math.min(position, target.length);
            target.splice(at, 0, ...copies);
          }
          if (each && operand.$sort !== undefined) sortArray(target, operand.$sort);
          if (each && operand.$slice !== undefined) {
            const slice = toNumber(operand.$slice);
            const kept = slice < 0 ? target.slice(Math.max(target.length + slice, 0)) : target.slice(0, slice);
            target.length = 0;
            target.push(...kept);
          }
        }
        setPath(result, path, target);
        break;
      }
      case '$pop': {
        const array = readArray(result, path, op);
        if (!array || array.length === 0) break;
        const direction = toNumber(operand);
        if (direction !== 1 && direction !== -1) throw badValue(`$pop expects 1 or -1, found: ${operand}`);
        setPath(result, path, direction === 1 ? array.slice(0, -1) : array.slice(1));
        break;
      }
      case '$pull':
      case '$pullAll': {
        const array = readArray(result, path, op);
        if (!array) break;
        let remove;
        if (op === '$pullAll') {
          if (!Array.isArray(operand)) throw badValue('$pullAll requires an array argument');
          remove = (element) => operand.some((value) => valuesEqual(element, value));
        } else {
          remove = pullPredicate(operand);
        }
        setPath(result, path, array.filter((element) => !remove(element)));
        break;
      }
      default:
        throw failed(`Unknown modifier: ${op}`, 9, 'FailedToParse');
    }
  }
  return { document: result, modified: serialize(result) !== serialize(document) };
}

function sortArray(array, spec) {
  if (isPlainObject(spec)) {
    const fields = normalizeSort(spec);
    const keyed = array.map((item, index) => ({ item, index, key: sortKeys(isPlainObject(item) ? item : {}, fields) }));
    keyed.sort((a, b) => compareKeys(a.key, b.key, fields) || a.index - b.index);
    keyed.forEach((entry, index) => {
      array[index] = entry.item;
    });
    return;
  }
  const direction = toNumber(spec);
  if (direction !== 1 && direction !== -1) throw badValue('The $sort is invalid: use 1/-1 to sort the whole element, or {field:1/-1} to sort embedded fields');
  array.sort((a, b) => compareValues(a, b) * direction);
}

/** Replacement document checks (replaceOne / findOneAndReplace / upsert). */
function validateReplacement(replacement) {
  if (!isPlainObject(replacement)) throw new MongoInvalidArgumentError('Replacement document must be an object');
  if (isUpdateDocument(replacement)) throw new MongoInvalidArgumentError('Replacement document must not contain atomic operators');
}

module.exports = { applyUpdate, validateUpdate, validateReplacement, isUpdateDocument };
