/**
 * Filter DSL, version 2.
 *
 * The whole filter is plain JSON, so it is portable: it survives an HTTP call, a
 * queue message, a config file or a function argument without any code change on
 * either side. Validate once with `validateFilter`, compile once with
 * `makeFilter` (results are cached by shape), then run the closure per row.
 *
 *   { "lang": "en" }                                  equality (shorthand)
 *   { "year": { "$gte": 2020, "$lt": 2025 } }         range
 *   { "tags": { "$in": ["ai", "ml"] } }               array contains / scalar in list
 *   { "text": { "$regex": "^invoice", "$options": "i" } }
 *   { "meta.source.url": { "$startsWith": "https" } }  dotted path into meta
 *   { "$and": [ {...}, { "$or": [ {...}, {...} ] } ] } logical
 *   { "$not": { "lang": "hi" } }
 *
 * Operator reference
 *   $eq $ne $gt $gte $lt $lte      compare (numbers, ISO dates and strings)
 *   $in $nin $all                  membership; arrays on either side are handled
 *   $exists                        key present (true) / absent (false)
 *   $size                          array length equals
 *   $regex $options                regular expression over a string field
 *   $contains $startsWith $endsWith   substring tests
 *   $type                          "string" | "number" | "boolean" | "array" | "object" | "null"
 *   $and $or $nor                  arrays of sub-filters
 *   $not                           single sub-filter
 */

import type { DocRecord } from './types';

export const FILTER_VERSION = 2;

export type Predicate = (doc: DocRecord) => boolean;

export class FilterError extends Error {
  readonly path: string;
  constructor(message: string, path: string) {
    super(`${path}: ${message}`);
    this.name = 'FilterError';
    this.path = path;
  }
}

const LOGICAL = new Set(['$and', '$or', '$nor', '$not']);
const OPS = new Set([
  '$eq',
  '$ne',
  '$gt',
  '$gte',
  '$lt',
  '$lte',
  '$in',
  '$nin',
  '$all',
  '$exists',
  '$size',
  '$regex',
  '$options',
  '$contains',
  '$startsWith',
  '$endsWith',
  '$type',
]);

/** Read a field out of a doc. Supports `id`, `text`, `meta.x`, and bare meta keys. */
export function getField(doc: DocRecord, field: string): unknown {
  if (field === 'id') return doc.id;
  if (field === 'text') return doc.text;
  if (field === 'meta') return doc.meta;
  const meta = doc.meta;
  if (!meta) return undefined;
  const key = field.startsWith('meta.') ? field.slice(5) : field;
  if (Object.prototype.hasOwnProperty.call(meta, key)) return meta[key];
  let cur: unknown = meta;
  for (const part of key.split('.')) {
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

function typeOf(v: unknown): string {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  return typeof v;
}

function asNumber(v: unknown): number | undefined {
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'string') {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
    const t = Date.parse(v); // ISO dates compare as time
    if (Number.isFinite(t)) return t;
  }
  return undefined;
}

function asString(v: unknown): string | undefined {
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return undefined;
}

/** `a` compared to `b` for ordering operators; undefined when not comparable. */
function cmp(a: unknown, b: unknown): number | undefined {
  const na = asNumber(a);
  const nb = asNumber(b);
  if (na !== undefined && nb !== undefined) return na - nb;
  const sa = asString(a);
  const sb = asString(b);
  if (sa !== undefined && sb !== undefined) return sa < sb ? -1 : sa > sb ? 1 : 0;
  return undefined;
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b) return false;
  if (a === null || b === null) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!deepEqual(a[i], b[i])) return false;
    return true;
  }
  if (typeof a === 'object' && typeof b === 'object') {
    const ka = Object.keys(a as object);
    const kb = Object.keys(b as object);
    if (ka.length !== kb.length) return false;
    for (const k of ka) {
      if (!Object.prototype.hasOwnProperty.call(b, k)) return false;
      if (!deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k])) return false;
    }
    return true;
  }
  return false;
}

/** Throws FilterError on anything the compiler would refuse to run. */
export function validateFilter(spec: unknown, path = 'filter'): void {
  if (spec === undefined || spec === null) return;
  if (typeof spec !== 'object' || Array.isArray(spec)) {
    throw new FilterError('must be a JSON object', path);
  }
  const obj = spec as Record<string, unknown>;
  if (Object.keys(obj).length === 0) return;

  for (const [key, value] of Object.entries(obj)) {
    const here = `${path}.${key}`;
    if (key.startsWith('$')) {
      if (!LOGICAL.has(key)) throw new FilterError(`unknown logical operator (supported: $and, $or, $nor, $not)`, here);
      if (key === '$not') {
        validateFilter(value, here);
        continue;
      }
      if (!Array.isArray(value) || value.length === 0) throw new FilterError('must be a non-empty array of filters', here);
      value.forEach((sub, i) => validateFilter(sub, `${here}[${i}]`));
      continue;
    }
    if (value === null || typeof value !== 'object' || Array.isArray(value)) continue; // shorthand eq / in
    const ops = value as Record<string, unknown>;
    for (const [op, arg] of Object.entries(ops)) {
      if (!op.startsWith('$')) {
        throw new FilterError(
          `field "${key}" got an object without operators — write {"${key}": {"$eq": {...}}} to match a whole object`,
          here,
        );
      }
      if (!OPS.has(op)) {
        throw new FilterError(`unknown operator ${op} (supported: ${[...OPS].join(' ')})`, `${here}.${op}`);
      }
      switch (op) {
        case '$in':
        case '$nin':
        case '$all':
          if (!Array.isArray(arg)) throw new FilterError('expects an array', `${here}.${op}`);
          break;
        case '$exists':
          if (typeof arg !== 'boolean') throw new FilterError('expects true or false', `${here}.${op}`);
          break;
        case '$size':
          if (!Number.isInteger(arg) || (arg as number) < 0) throw new FilterError('expects a non-negative integer', `${here}.${op}`);
          break;
        case '$regex':
          if (typeof arg !== 'string') throw new FilterError('expects a string pattern', `${here}.${op}`);
          if (arg.length > 200) throw new FilterError('pattern longer than 200 characters', `${here}.${op}`);
          try {
            new RegExp(arg);
          } catch (err) {
            throw new FilterError(`invalid pattern: ${(err as Error).message}`, `${here}.${op}`);
          }
          break;
        case '$options':
          if (typeof arg !== 'string' || !/^[imsu]*$/.test(arg)) {
            throw new FilterError('expects a flags string made of i m s u', `${here}.${op}`);
          }
          break;
        case '$type':
          if (!['string', 'number', 'boolean', 'array', 'object', 'null'].includes(String(arg))) {
            throw new FilterError('expects one of string number boolean array object null', `${here}.${op}`);
          }
          break;
        case '$gt':
        case '$gte':
        case '$lt':
        case '$lte':
          if (asNumber(arg) === undefined && typeof arg !== 'string') {
            throw new FilterError('expects a number, numeric string or ISO date', `${here}.${op}`);
          }
          break;
        default:
          break;
      }
    }
  }
}

function compileField(field: string, want: unknown): Predicate {
  // shorthand: scalar -> eq, array -> in
  if (want === null || typeof want !== 'object') {
    return (d) => deepEqual(getField(d, field), want);
  }
  if (Array.isArray(want)) {
    const list = want;
    return (d) => {
      const v = getField(d, field);
      if (Array.isArray(v)) return v.some((x) => list.some((y) => deepEqual(x, y)));
      return list.some((y) => deepEqual(v, y));
    };
  }

  const ops = want as Record<string, unknown>;
  const tests: Predicate[] = [];
  const options = typeof ops.$options === 'string' ? ops.$options : '';

  for (const [op, arg] of Object.entries(ops)) {
    switch (op) {
      case '$options':
        break; // consumed by $regex
      case '$eq':
        tests.push((d) => deepEqual(getField(d, field), arg));
        break;
      case '$ne':
        tests.push((d) => !deepEqual(getField(d, field), arg));
        break;
      case '$gt':
        tests.push((d) => {
          const c = cmp(getField(d, field), arg);
          return c !== undefined && c > 0;
        });
        break;
      case '$gte':
        tests.push((d) => {
          const c = cmp(getField(d, field), arg);
          return c !== undefined && c >= 0;
        });
        break;
      case '$lt':
        tests.push((d) => {
          const c = cmp(getField(d, field), arg);
          return c !== undefined && c < 0;
        });
        break;
      case '$lte':
        tests.push((d) => {
          const c = cmp(getField(d, field), arg);
          return c !== undefined && c <= 0;
        });
        break;
      case '$in': {
        const list = arg as unknown[];
        tests.push((d) => {
          const v = getField(d, field);
          if (Array.isArray(v)) return v.some((x) => list.some((y) => deepEqual(x, y)));
          return list.some((y) => deepEqual(v, y));
        });
        break;
      }
      case '$nin': {
        const list = arg as unknown[];
        tests.push((d) => {
          const v = getField(d, field);
          if (Array.isArray(v)) return !v.some((x) => list.some((y) => deepEqual(x, y)));
          return !list.some((y) => deepEqual(v, y));
        });
        break;
      }
      case '$all': {
        const list = arg as unknown[];
        tests.push((d) => {
          const v = getField(d, field);
          if (!Array.isArray(v)) return false;
          return list.every((y) => v.some((x) => deepEqual(x, y)));
        });
        break;
      }
      case '$exists':
        tests.push((d) => (getField(d, field) !== undefined) === Boolean(arg));
        break;
      case '$size': {
        const n = Number(arg);
        tests.push((d) => {
          const v = getField(d, field);
          return Array.isArray(v) && v.length === n;
        });
        break;
      }
      case '$regex': {
        const re = new RegExp(String(arg), options);
        tests.push((d) => {
          const v = getField(d, field);
          if (Array.isArray(v)) return v.some((x) => re.test(String(x)));
          const s = asString(v);
          return s !== undefined && re.test(s);
        });
        break;
      }
      case '$contains': {
        const needle = String(arg).toLowerCase();
        tests.push((d) => {
          const v = getField(d, field);
          if (Array.isArray(v)) return v.some((x) => deepEqual(x, arg) || String(x).toLowerCase().includes(needle));
          const s = asString(v);
          return s !== undefined && s.toLowerCase().includes(needle);
        });
        break;
      }
      case '$startsWith': {
        const prefix = String(arg);
        tests.push((d) => {
          const s = asString(getField(d, field));
          return s !== undefined && s.startsWith(prefix);
        });
        break;
      }
      case '$endsWith': {
        const suffix = String(arg);
        tests.push((d) => {
          const s = asString(getField(d, field));
          return s !== undefined && s.endsWith(suffix);
        });
        break;
      }
      case '$type': {
        const want2 = String(arg);
        tests.push((d) => typeOf(getField(d, field)) === want2);
        break;
      }
      default:
        throw new FilterError(`unknown operator ${op}`, `filter.${field}`);
    }
  }

  return (d) => {
    for (let i = 0; i < tests.length; i++) if (!tests[i](d)) return false;
    return true;
  };
}

function compile(spec: Record<string, unknown>): Predicate {
  const parts: Predicate[] = [];

  for (const [key, value] of Object.entries(spec)) {
    if (key === '$and') {
      const subs = (value as Record<string, unknown>[]).map(compile);
      parts.push((d) => subs.every((f) => f(d)));
      continue;
    }
    if (key === '$or') {
      const subs = (value as Record<string, unknown>[]).map(compile);
      parts.push((d) => subs.some((f) => f(d)));
      continue;
    }
    if (key === '$nor') {
      const subs = (value as Record<string, unknown>[]).map(compile);
      parts.push((d) => !subs.some((f) => f(d)));
      continue;
    }
    if (key === '$not') {
      const sub = compile(value as Record<string, unknown>);
      parts.push((d) => !sub(d));
      continue;
    }
    parts.push(compileField(key, value));
  }

  return (d) => {
    for (let i = 0; i < parts.length; i++) if (!parts[i](d)) return false;
    return true;
  };
}

const CACHE_LIMIT = 256;
const cache = new Map<string, Predicate>();

/** Compile a filter. Results are cached by shape, so a hot query reuses one closure. */
export function makeFilter(spec?: Record<string, unknown>): Predicate | null {
  if (spec === undefined || spec === null) return null;
  if (typeof spec !== 'object' || Array.isArray(spec)) {
    // silently ignoring a malformed filter returns unfiltered rows, which in a
    // multi-tenant index leaks other tenants' data. Fail loudly instead.
    throw new FilterError(`must be a JSON object, got ${Array.isArray(spec) ? 'an array' : typeof spec}`, 'filter');
  }
  const keys = Object.keys(spec);
  if (keys.length === 0) return null;
  const key = JSON.stringify(spec);
  const hit = cache.get(key);
  if (hit) return hit;
  validateFilter(spec);
  const fn = compile(spec);
  if (cache.size >= CACHE_LIMIT) {
    const oldest = cache.keys().next();
    if (!oldest.done) cache.delete(oldest.value);
  }
  cache.set(key, fn);
  return fn;
}

export function filterCacheSize(): number {
  return cache.size;
}
