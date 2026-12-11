'use strict';

const { bsonType, isPlainObject, toRegExp } = require('./types');
const { splitPath, isIndex } = require('./paths');

/**
 * MongoDB filter / sort -> SQL for SQLite JSON1 (sqlite_json1).
 *
 * The WHERE clause is a PRE-FILTER: it may select more rows than the MongoDB filter
 * (never fewer); every row is then checked again by QueryMatcher in JavaScript. So
 * operators that cannot be expressed exactly are simply translated to TRUE and stay
 * correct. Values are always bound parameters; field names only appear as JSON path
 * literals built from validated path segments.
 *
 * pathInfo(path) -> { mask } | null describes what is known about a path (tracked for
 * indexed fields, see SQLiteJson1Adapter): when no array was ever stored on the path,
 * the array guards are dropped and the expression can use the index.
 */

const MASK = Object.freeze({
  ARRAY: 1, NULL: 2, NUMBER: 4, STRING: 8, BOOL: 16, DATE: 32, OID: 64, OBJECT: 128, OTHER: 256,
});

const TRUE = { sql: '1', params: [], exact: false };

function safeSegment(part) {
  return !isIndex(part) && !/["\\]/.test(part) && part !== '';
}

/** '$."a"."b"' JSON path literal (single quotes doubled), or null when not expressible. */
function jsonPath(parts, tag) {
  if (!parts.every(safeSegment)) return null;
  const all = tag ? parts.concat(tag) : parts;
  return `'$${all.map((part) => `."${part}"`).join('').replace(/'/g, "''")}'`;
}

const extract = (parts, tag) => `json_extract(doc, ${jsonPath(parts, tag)})`;
const typeOf = (parts, tag) => `json_type(doc, ${jsonPath(parts, tag)})`;

/** Valued mask of one document for a path (used to maintain pathInfo). */
function pathMask(document, parts) {
  let mask = 0;
  const visit = (value, index) => {
    if (Array.isArray(value)) {
      mask |= MASK.ARRAY;
      if (index === parts.length) return;
      value.forEach((element) => visit(element, index));
      return;
    }
    if (index === parts.length) {
      mask |= leafMask(value);
      return;
    }
    if (isPlainObject(value)) visit(value[parts[index]], index + 1);
    else mask |= MASK.NULL;
  };
  visit(document, 0);
  return mask;
}

function leafMask(value) {
  switch (bsonType(value)) {
    case 'null':
      return MASK.NULL;
    case 'number':
      return typeof value === 'number' && Number.isFinite(value) ? MASK.NUMBER : MASK.OTHER;
    case 'string':
      return MASK.STRING;
    case 'bool':
      return MASK.BOOL;
    case 'date':
      return MASK.DATE;
    case 'objectId':
      return MASK.OID;
    case 'object':
      return MASK.OBJECT;
    default:
      return MASK.OTHER;
  }
}

/** Mask -> 'value' | 'date' | 'oid' (the expression giving a comparable scalar), or null. */
function scalarKind(mask) {
  if (mask === undefined || mask === null) return null;
  if (mask & (MASK.ARRAY | MASK.OBJECT | MASK.OTHER)) return null;
  const types = mask & ~MASK.NULL;
  if (types === 0 || types === MASK.NUMBER || types === MASK.STRING || types === MASK.BOOL) return 'value';
  if (types === MASK.DATE) return 'date';
  if (types === MASK.OID) return 'oid';
  return null;
}

/** SQL expression an index / ORDER BY should use for a path with this mask. */
function scalarExpression(parts, mask) {
  const kind = scalarKind(mask);
  if (kind === 'date') return extract(parts, '$date');
  if (kind === 'oid') return extract(parts, '$oid');
  return extract(parts);
}

class Translator {
  constructor(pathInfo) {
    this.pathInfo = pathInfo || (() => null);
  }

  // OR-ed conditions that make a row a candidate whatever its value (arrays on the path).
  guards(parts, { leafArray = true, object = false } = {}) {
    const info = this.pathInfo(parts.join('.'));
    const mask = info ? info.mask : undefined;
    const out = [];
    if (mask === undefined || mask & MASK.ARRAY) {
      const last = leafArray ? parts.length : parts.length - 1;
      for (let length = 1; length <= last; length++) out.push(`${typeOf(parts.slice(0, length))} = 'array'`);
    }
    if (object && (mask === undefined || mask & (MASK.OBJECT | MASK.OTHER))) out.push(`${typeOf(parts)} = 'object'`);
    return out;
  }

  withGuards(core, params, parts, options) {
    const guards = this.guards(parts, options);
    if (!guards.length) return { sql: core, params };
    return { sql: `(${core} OR ${guards.join(' OR ')})`, params };
  }

  equality(parts, value) {
    switch (bsonType(value)) {
      case 'number':
        if (typeof value !== 'number' || !Number.isFinite(value)) return TRUE;
        return this.withGuards(`${extract(parts)} = ?`, [value], parts, { object: true });
      case 'string':
        return this.withGuards(`${extract(parts)} = ?`, [value], parts);
      case 'bool':
        return this.withGuards(`${typeOf(parts)} = '${value ? 'true' : 'false'}'`, [], parts);
      case 'date':
        if (Number.isNaN(value.getTime())) return TRUE;
        return this.withGuards(`${extract(parts, '$date')} = ?`, [value.getTime()], parts);
      case 'objectId':
        return this.withGuards(`${extract(parts, '$oid')} = ?`, [value.toHexString()], parts);
      default:
        return TRUE;
    }
  }

  comparison(parts, op, value) {
    const sqlOp = { $gt: '>', $gte: '>=', $lt: '<', $lte: '<=' }[op];
    switch (bsonType(value)) {
      case 'number': {
        if (typeof value !== 'number' || !Number.isFinite(value)) return TRUE;
        // Every TEXT value sorts after every number in SQLite: "< ''" keeps numbers only.
        const core = op === '$gt' || op === '$gte' ? `${extract(parts)} ${sqlOp} ? AND ${extract(parts)} < ''` : `${extract(parts)} ${sqlOp} ?`;
        return this.withGuards(`(${core})`, [value], parts, { object: true });
      }
      case 'string': {
        const core = op === '$lt' || op === '$lte' ? `${extract(parts)} ${sqlOp} ? AND ${extract(parts)} >= ''` : `${extract(parts)} ${sqlOp} ?`;
        return this.withGuards(`(${core})`, [value], parts);
      }
      case 'date':
        if (Number.isNaN(value.getTime())) return TRUE;
        return this.withGuards(`${extract(parts, '$date')} ${sqlOp} ?`, [value.getTime()], parts);
      case 'objectId':
        return this.withGuards(`${extract(parts, '$oid')} ${sqlOp} ?`, [value.toHexString()], parts);
      default:
        return TRUE;
    }
  }

  typeCondition(parts, spec) {
    const list = Array.isArray(spec) ? spec : [spec];
    const cores = [];
    for (const item of list) {
      switch (item) {
        case 'string':
        case 2:
          cores.push(`${typeOf(parts)} = 'text'`);
          break;
        case 'bool':
        case 8:
          cores.push(`${typeOf(parts)} IN ('true', 'false')`);
          break;
        case 'date':
        case 9:
          cores.push(`${typeOf(parts, '$date')} IS NOT NULL`);
          break;
        case 'objectId':
        case 7:
          cores.push(`${typeOf(parts, '$oid')} IS NOT NULL`);
          break;
        case 'number':
        case 'double':
        case 'int':
        case 'long':
        case 1:
        case 16:
        case 18:
          cores.push(`${typeOf(parts)} IN ('integer', 'real', 'object')`);
          break;
        default:
          return TRUE;
      }
    }
    return this.withGuards(`(${cores.join(' OR ')})`, [], parts);
  }

  field(path, condition) {
    const parts = splitPath(path);
    if (!jsonPath(parts)) return TRUE;
    const isOps = isPlainObject(condition) && Object.keys(condition).length > 0 && Object.keys(condition)[0].startsWith('$');
    if (!isOps) return toRegExp(condition) ? TRUE : this.equality(parts, condition === undefined ? null : condition);
    const parts2 = [];
    for (const op of Object.keys(condition)) {
      const value = condition[op];
      switch (op) {
        case '$eq':
          parts2.push(this.equality(parts, value));
          break;
        case '$gt':
        case '$gte':
        case '$lt':
        case '$lte':
          parts2.push(this.comparison(parts, op, value));
          break;
        case '$in': {
          if (!Array.isArray(value) || value.length === 0 || value.some((item) => toRegExp(item))) {
            parts2.push(TRUE);
            break;
          }
          parts2.push(this.or(value.map((item) => this.equality(parts, item))));
          break;
        }
        case '$exists':
          parts2.push(value ? this.withGuards(`${typeOf(parts)} IS NOT NULL`, [], parts, { leafArray: false }) : TRUE);
          break;
        case '$type':
          parts2.push(this.typeCondition(parts, value));
          break;
        default:
          parts2.push(TRUE);
      }
    }
    return this.and(parts2);
  }

  and(list) {
    const kept = list.filter((item) => item.sql !== '1');
    if (!kept.length) return TRUE;
    if (kept.length === 1) return kept[0];
    return { sql: kept.map((item) => item.sql).join(' AND '), params: kept.flatMap((item) => item.params) };
  }

  or(list) {
    if (!list.length || list.some((item) => item.sql === '1')) return TRUE;
    if (list.length === 1) return list[0];
    return { sql: `(${list.map((item) => item.sql).join(' OR ')})`, params: list.flatMap((item) => item.params) };
  }

  filter(filter) {
    if (!isPlainObject(filter)) return TRUE;
    const list = [];
    for (const key of Object.keys(filter)) {
      const value = filter[key];
      if (key === '$and' && Array.isArray(value)) list.push(this.and(value.map((clause) => this.filter(clause))));
      else if (key === '$or' && Array.isArray(value)) list.push(this.or(value.map((clause) => this.filter(clause))));
      else if (key.startsWith('$')) list.push(TRUE);
      else list.push(this.field(key, value));
    }
    return this.and(list);
  }

  /**
   * ORDER BY terms. Paths known to hold one scalar type use the plain expression (can use
   * an index); other paths use a BSON-type rank + value. Rows whose sort value cannot be
   * ordered exactly in SQL (arrays, objects...) are rejected later by the adapter.
   */
  orderBy(fields) {
    const terms = [];
    for (const field of fields) {
      const { parts, direction } = field;
      if (!jsonPath(parts)) return null;
      const dir = direction === 1 ? 'ASC' : 'DESC';
      const info = this.pathInfo(field.path);
      if (info && scalarKind(info.mask)) {
        terms.push(`${scalarExpression(parts, info.mask)} ${dir}`);
        continue;
      }
      const type = typeOf(parts);
      const rank = `CASE WHEN ${type} IS NULL OR ${type} = 'null' THEN 1 WHEN ${type} IN ('integer', 'real') THEN 2 WHEN ${type} = 'text' THEN 3 `
        + `WHEN ${type} = 'object' THEN (CASE WHEN ${typeOf(parts, '$oid')} IS NOT NULL THEN 7 WHEN ${typeOf(parts, '$date')} IS NOT NULL THEN 9 ELSE 4 END) `
        + `WHEN ${type} = 'array' THEN 5 ELSE 8 END`;
      const value = `CASE WHEN ${type} = 'object' THEN COALESCE(${extract(parts, '$date')}, ${extract(parts, '$oid')}) ELSE ${extract(parts)} END`;
      terms.push(`${rank} ${dir}`, `${value} ${dir}`);
    }
    return terms;
  }
}

module.exports = { Translator, MASK, pathMask, scalarKind, scalarExpression, jsonPath, extract, TRUE };
