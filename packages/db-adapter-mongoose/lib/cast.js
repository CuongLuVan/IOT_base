'use strict';

const { requireCore } = require('./core');
const { CastError, ValidatorError, ValidationError, StrictModeError } = require('./errors');

const types = requireCore('core/types');
const { splitPath } = requireCore('core/paths');

const { ObjectId, Decimal128, isPlainObject, toRegExp, cloneValue } = types;

const KIND = Object.freeze({
  String: 'string', Number: 'Number', Boolean: 'Boolean', Date: 'date', ObjectID: 'ObjectId', Buffer: 'Buffer', Decimal128: 'Decimal128',
});

const TRUE_VALUES = [true, 'true', 1, '1', 'yes'];
const FALSE_VALUES = [false, 'false', 0, '0', 'no'];

/** Casts one value to a Mongoose 5 schema type; throws CastError. */
function castValue(instance, value, path) {
  if (value === null || value === undefined) return value;
  const fail = () => new CastError(KIND[instance] || instance, value, path);
  switch (instance) {
    case 'Mixed':
      return value;
    case 'String':
      if (typeof value === 'string') return value;
      if (Array.isArray(value)) throw fail();
      if (value._id && typeof value._id === 'string') return value._id;
      if (typeof value === 'object' || typeof value === 'function') {
        if (value.toString && value.toString !== Object.prototype.toString) return value.toString();
        throw fail();
      }
      return String(value);
    case 'Number': {
      if (typeof value === 'number') {
        if (Number.isNaN(value)) throw fail();
        return value;
      }
      if (value === '') return null;
      if (typeof value === 'string' || typeof value === 'boolean') {
        const number = typeof value === 'boolean' ? Number(value) : Number(value);
        if (Number.isNaN(number)) throw fail();
        return number;
      }
      if (value instanceof Number) return value.valueOf();
      if (value && (value._bsontype === 'Long' || value._bsontype === 'Decimal128' || value._bsontype === 'Double' || value._bsontype === 'Int32')) {
        return Number(value.toString());
      }
      if (Array.isArray(value) || typeof value === 'object') throw fail();
      throw fail();
    }
    case 'Boolean':
      if (TRUE_VALUES.includes(value)) return true;
      if (FALSE_VALUES.includes(value)) return false;
      throw fail();
    case 'Date': {
      if (value instanceof Date) {
        if (Number.isNaN(value.getTime())) throw fail();
        return value;
      }
      let date;
      if (typeof value === 'number' || value instanceof Number) date = new Date(Number(value));
      else if (typeof value === 'string' && value.trim() !== '' && !Number.isNaN(Number(value)) && (Number(value) >= 275761 || Number(value) < -271820)) {
        date = new Date(Number(value));
      } else if (typeof value === 'string') date = new Date(value);
      else if (typeof value.valueOf === 'function' && typeof value.valueOf() === 'number') date = new Date(value.valueOf());
      if (!date || Number.isNaN(date.getTime())) throw fail();
      return date;
    }
    case 'ObjectID':
      if (value._bsontype === 'ObjectId' || value._bsontype === 'ObjectID') return value;
      if (typeof value === 'string' && /^[0-9a-fA-F]{24}$/.test(value)) return ObjectId.createFromHexString(value);
      if (isPlainObject(value) && value._id !== undefined) return castValue(instance, value._id, path);
      throw fail();
    case 'Buffer':
      if (Buffer.isBuffer(value)) return value;
      if (value._bsontype === 'Binary') return value;
      if (typeof value === 'string' || Array.isArray(value)) return Buffer.from(value);
      throw fail();
    case 'Decimal128':
      if (value._bsontype === 'Decimal128') return value;
      try {
        return Decimal128.fromString(String(value));
      } catch (_) {
        throw fail();
      }
    default:
      return value;
  }
}

function castPathValue(schemaType, value, path) {
  if (schemaType.instance !== 'Array') return applyTransforms(schemaType, castValue(schemaType.instance, value, path));
  if (value === null || value === undefined) return value;
  const list = Array.isArray(value) ? value : [value];
  return list.map((item) => castValue(schemaType.caster, item, path));
}

function applyTransforms(schemaType, value) {
  const options = schemaType.options || {};
  if (typeof value !== 'string') return value;
  let result = value;
  if (options.trim) result = result.trim();
  if (options.lowercase) result = result.toLowerCase();
  if (options.uppercase) result = result.toUpperCase();
  return result;
}

function defaultValue(schemaType, document) {
  const options = schemaType.options || {};
  if (schemaType.instance === 'ObjectID' && options.auto) return new ObjectId();
  if (!('default' in options)) return schemaType.instance === 'Array' ? [] : undefined;
  const value = typeof options.default === 'function' ? options.default.call(document) : options.default;
  return cloneValue(value);
}

function hasDefault(schemaType) {
  const options = schemaType.options || {};
  return schemaType.instance === 'Array' || 'default' in options || (schemaType.instance === 'ObjectID' && options.auto);
}

function getIn(object, parts) {
  let value = object;
  for (const part of parts) {
    if (!isPlainObject(value)) return undefined;
    value = value[part];
  }
  return value;
}

function setIn(object, parts, value) {
  let target = object;
  for (let index = 0; index < parts.length - 1; index++) {
    if (!isPlainObject(target[parts[index]])) target[parts[index]] = {};
    target = target[parts[index]];
  }
  target[parts[parts.length - 1]] = value;
}

/** Removes empty objects (Mongoose "minimize"), keeps empty arrays. */
function minimize(value) {
  if (!isPlainObject(value)) return value;
  for (const key of Object.keys(value)) {
    const item = value[key];
    if (item === undefined) {
      delete value[key];
      continue;
    }
    if (isPlainObject(item)) {
      minimize(item);
      if (Object.keys(item).length === 0) delete value[key];
    }
  }
  return value;
}

/**
 * Builds a new document like `new Model(obj)` in Mongoose 5: paths with defaults first
 * (schema order), then the given fields (input order), cast and strict-filtered.
 * Returns { document, castErrors: [[path, error]] }.
 */
function buildDocument(schema, input = {}, { applyDefaults = true } = {}) {
  const document = {};
  const castErrors = [];
  const strict = schema.options.strict;
  const set = (path, value) => {
    const schemaType = schema.paths.get(path);
    try {
      setIn(document, splitPath(path), schemaType ? castPathValue(schemaType, value, path) : cloneValue(value));
    } catch (error) {
      if (error.name !== 'CastError') throw error;
      castErrors.push([path, error]);
    }
  };
  const done = new Set();
  if (applyDefaults) {
    for (const [path, schemaType] of schema.paths) {
      if (!hasDefault(schemaType)) continue;
      const given = getIn(input, splitPath(path));
      const value = given === undefined ? defaultValue(schemaType, document) : given;
      if (value !== undefined) set(path, value);
      done.add(path);
    }
  }
  const visit = (object, prefix) => {
    for (const key of Object.keys(object)) {
      const path = prefix + key;
      const value = object[key];
      if (value === undefined || done.has(path)) continue;
      if (schema.paths.has(path)) {
        set(path, value);
      } else if (schema.nested.has(path) && isPlainObject(value)) {
        visit(value, `${path}.`);
      } else if (path === schema.options.versionKey) {
        set(path, value);
      } else if (strict === false) {
        setIn(document, splitPath(path), cloneValue(value));
      } else if (strict === 'throw') {
        throw new StrictModeError(path);
      }
    }
  };
  visit(input, '');
  if (schema.options.minimize !== false) minimize(document);
  return { document, castErrors };
}

/** Mongoose-like validation (required, enum, min / max, lengths, match, validate). */
async function validateDocument(schema, document, modelName, castErrors = []) {
  const error = new ValidationError(modelName);
  for (const [path, castError] of castErrors) {
    const copy = new CastError(castError.kind, castError.value, path);
    error.addError(path, copy);
  }
  for (const [path, schemaType] of schema.paths) {
    if (error.errors[path]) continue;
    const options = schemaType.options || {};
    const value = getIn(document, splitPath(path));
    const fail = (message, kind) => error.addError(path, new ValidatorError({ message, path, value, kind }));
    const required = typeof options.required === 'function' ? options.required.call(document) : options.required;
    const isRequired = Array.isArray(required) ? required[0] : required;
    if (isRequired) {
      const missing = value === undefined || value === null || (schemaType.instance === 'String' && value === '');
      if (missing) {
        fail(Array.isArray(required) && required[1] ? required[1] : `Path \`${path}\` is required.`, 'required');
        continue;
      }
    }
    if (value === undefined || value === null) continue;
    const bound = (spec) => (Array.isArray(spec) ? { value: spec[0], message: spec[1] } : isPlainObject(spec) && 'values' in spec ? { value: spec.values, message: spec.message } : { value: spec });
    if (options.enum !== undefined && schemaType.instance === 'String') {
      const { value: values, message } = bound(options.enum);
      const list = Array.isArray(values) ? values : Object.values(values);
      if (!list.includes(value)) fail(message || `\`${value}\` is not a valid enum value for path \`${path}\`.`, 'enum');
    }
    for (const [name, compare] of [['min', (a, b) => a < b], ['max', (a, b) => a > b]]) {
      if (options[name] === undefined) continue;
      const { value: limit, message } = Array.isArray(options[name]) ? { value: options[name][0], message: options[name][1] } : { value: options[name] };
      const actual = value instanceof Date ? value.getTime() : value;
      const target = limit instanceof Date ? limit.getTime() : limit;
      if (compare(actual, target)) {
        fail(message || `Path \`${path}\` (${value}) is ${name === 'min' ? 'less' : 'more'} than ${name === 'min' ? 'minimum' : 'maximum'} allowed value (${limit}).`, name);
      }
    }
    if (typeof value === 'string') {
      if (options.minlength !== undefined && value.length < (Array.isArray(options.minlength) ? options.minlength[0] : options.minlength)) {
        fail(`Path \`${path}\` (\`${value}\`) is shorter than the minimum allowed length (${options.minlength}).`, 'minlength');
      }
      if (options.maxlength !== undefined && value.length > (Array.isArray(options.maxlength) ? options.maxlength[0] : options.maxlength)) {
        fail(`Path \`${path}\` (\`${value}\`) is longer than the maximum allowed length (${options.maxlength}).`, 'maxlength');
      }
      if (options.match !== undefined) {
        const regex = toRegExp(Array.isArray(options.match) ? options.match[0] : options.match);
        if (regex && !regex.test(value)) fail(`Path \`${path}\` is invalid (${value}).`, 'regexp');
      }
    }
    if (options.validate !== undefined) {
      const validators = Array.isArray(options.validate) && typeof options.validate[0] !== 'function' ? options.validate
        : Array.isArray(options.validate) ? [{ validator: options.validate[0], message: options.validate[1] }]
          : [typeof options.validate === 'function' ? { validator: options.validate } : options.validate];
      for (const validator of validators) {
        let ok;
        try {
          // eslint-disable-next-line no-await-in-loop
          ok = await validator.validator.call(document, value);
        } catch (validationError) {
          ok = false;
        }
        if (ok === false) {
          const message = typeof validator.message === 'function' ? validator.message({ path, value }) : validator.message;
          fail(message ? String(message).replace('{PATH}', path).replace('{VALUE}', value) : `Validator failed for path \`${path}\` with value \`${value}\``, validator.type || 'user defined');
          break;
        }
      }
    }
  }
  if (Object.keys(error.errors).length) throw error;
}

// ---- queries --------------------------------------------------------------------------

const VALUE_OPS = new Set(['$eq', '$ne', '$gt', '$gte', '$lt', '$lte']);
const ARRAY_OPS = new Set(['$in', '$nin', '$all']);

function castConditionValue(schemaType, value, path, modelName) {
  if (value === null || value === undefined || toRegExp(value)) return value;
  const instance = schemaType.instance === 'Array' ? schemaType.caster : schemaType.instance;
  try {
    if (schemaType.instance === 'Array' && Array.isArray(value)) return value.map((item) => castValue(instance, item, path));
    return castValue(instance, value, path);
  } catch (error) {
    if (error.name === 'CastError') throw new CastError(error.kind, value, path, undefined, modelName);
    throw error;
  }
}

/** Casts a query filter with the schema (Mongoose 5: strictQuery false, unknown paths kept). */
function castFilter(schema, filter, modelName) {
  if (!isPlainObject(filter)) return filter;
  const result = {};
  for (const key of Object.keys(filter)) {
    const value = filter[key];
    if (key === '$and' || key === '$or' || key === '$nor') {
      result[key] = Array.isArray(value) ? value.map((clause) => castFilter(schema, clause, modelName)) : value;
      continue;
    }
    const schemaType = schema.paths.get(key);
    if (key.startsWith('$') || !schemaType || schemaType.instance === 'Mixed') {
      result[key] = value;
      continue;
    }
    const isOps = isPlainObject(value) && Object.keys(value).length > 0 && Object.keys(value)[0].startsWith('$');
    if (!isOps) {
      // { n: [1, 2] } on a non-array path means { n: { $in: [1, 2] } }.
      if (Array.isArray(value) && schemaType.instance !== 'Array') {
        result[key] = { $in: value.map((item) => castConditionValue(schemaType, item, key, modelName)) };
      } else {
        result[key] = castConditionValue(schemaType, value, key, modelName);
      }
      continue;
    }
    const ops = {};
    for (const op of Object.keys(value)) {
      const operand = value[op];
      if (VALUE_OPS.has(op)) ops[op] = castConditionValue(schemaType, operand, key, modelName);
      else if (ARRAY_OPS.has(op) && Array.isArray(operand)) {
        ops[op] = operand.map((item) => castConditionValue({ ...schemaType, instance: schemaType.instance === 'Array' ? schemaType.caster : schemaType.instance }, item, key, modelName));
      } else if (op === '$exists') ops[op] = Boolean(operand);
      else if (op === '$size') ops[op] = Number(operand);
      else if (op === '$not' && isPlainObject(operand)) ops[op] = castFilter(schema, { [key]: operand }, modelName)[key];
      else ops[op] = operand;
    }
    result[key] = ops;
  }
  return result;
}

const SET_OPS = new Set(['$set', '$setOnInsert']);

/**
 * Update casting (Mongoose 5 defaults): fields without an operator go to $set, values are
 * cast, paths unknown to a strict schema are removed.
 */
function castUpdate(schema, update, modelName, { overwrite = false, timestamps = true, upsert = false } = {}) {
  if (!isPlainObject(update)) return update;
  if (overwrite) {
    const { document, castErrors } = buildDocument(schema, update, { applyDefaults: false });
    if (castErrors.length) throw castErrors[0][1];
    return document;
  }
  const result = {};
  for (const key of Object.keys(update)) {
    if (key.startsWith('$')) {
      result[key] = { ...(result[key] || {}), ...update[key] };
    } else {
      result.$set = { ...(result.$set || {}), [key]: update[key] };
    }
  }
  const strict = schema.options.strict;
  for (const op of Object.keys(result)) {
    const fields = result[op];
    if (!isPlainObject(fields)) continue;
    for (const path of Object.keys(fields)) {
      const schemaType = schema.paths.get(path) || schema.paths.get(path.replace(/\.\d+$/, '').replace(/\.\$(\[\])?$/, ''));
      const known = schemaType || schema.nested.has(path) || path.split('.').some((_, index, parts) => {
        const prefix = parts.slice(0, index + 1).join('.');
        const type = schema.paths.get(prefix);
        return type && type.instance === 'Mixed';
      });
      if (!known && path !== schema.options.versionKey) {
        if (strict === 'throw') throw new StrictModeError(path);
        if (strict !== false) {
          delete fields[path];
          continue;
        }
      }
      if (!schemaType || schemaType.instance === 'Mixed') continue;
      try {
        if (SET_OPS.has(op)) fields[path] = castPathValue(schemaType, fields[path], path);
        else if (op === '$inc' || op === '$mul' || op === '$min' || op === '$max') {
          fields[path] = castValue(op === '$inc' || op === '$mul' ? 'Number' : schemaType.instance, fields[path], path);
        } else if ((op === '$push' || op === '$addToSet') && schemaType.instance === 'Array') {
          const operand = fields[path];
          if (isPlainObject(operand) && Array.isArray(operand.$each)) {
            fields[path] = { ...operand, $each: operand.$each.map((item) => castValue(schemaType.caster, item, path)) };
          } else fields[path] = castValue(schemaType.caster, operand, path);
        }
      } catch (error) {
        // Mongoose 5 update cast errors do not name the model.
        if (error.name === 'CastError') throw new CastError(error.kind, error.value, path);
        throw error;
      }
    }
    if (Object.keys(fields).length === 0) delete result[op];
  }
  if (timestamps && schema.timestampPaths) {
    const now = new Date();
    const { createdAt, updatedAt } = schema.timestampPaths;
    if (updatedAt) result.$set = { ...(result.$set || {}), [updatedAt]: now };
    if (createdAt && upsert) result.$setOnInsert = { ...(result.$setOnInsert || {}), [createdAt]: now };
  }
  return result;
}

module.exports = {
  castValue, castPathValue, buildDocument, validateDocument, castFilter, castUpdate, minimize, defaultValue, hasDefault, getIn, setIn, ValidationError,
};
