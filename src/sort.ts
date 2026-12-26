/**
 * Sorting. Portable like the filter: plain JSON in, deterministic order out.
 *
 *   "year:desc"                          one key, string form
 *   ["year:desc", "score:asc"]           several keys, first wins
 *   [{ "field": "year", "order": "desc" }, { "field": "id" }]
 *
 * Missing values always sort last, whatever the direction, so a page never
 * starts with a wall of nulls. Numbers compare numerically, strings
 * lexicographically, ISO dates by time; mixed types fall back to string order.
 */

import { getField } from './filter';
import type { DocRecord } from './types';

export type SortDir = 'asc' | 'desc';

export interface SortKey {
  field: string;
  dir: SortDir;
}

export class SortError extends Error {
  constructor(message: string) {
    super(`sort: ${message}`);
    this.name = 'SortError';
  }
}

function parseOne(entry: unknown, index: number): SortKey {
  if (typeof entry === 'string') {
    const parts = entry.split(':');
    const field = parts[0]?.trim();
    if (!field) throw new SortError(`entry ${index} has no field name`);
    const dir = (parts[1] ?? 'asc').trim().toLowerCase();
    if (dir !== 'asc' && dir !== 'desc') throw new SortError(`entry ${index} direction must be "asc" or "desc", got "${parts[1]}"`);
    if (parts.length > 2) throw new SortError(`entry ${index} has extra ":": "${entry}"`);
    return { field, dir: dir as SortDir };
  }
  if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
    const obj = entry as Record<string, unknown>;
    const field = typeof obj.field === 'string' ? obj.field : '';
    if (!field) throw new SortError(`entry ${index} needs a "field"`);
    const raw = obj.order ?? obj.dir ?? 'asc';
    const dir = String(raw).toLowerCase();
    if (dir !== 'asc' && dir !== 'desc') throw new SortError(`entry ${index} order must be "asc" or "desc"`);
    return { field, dir: dir as SortDir };
  }
  throw new SortError(`entry ${index} must be a string like "year:desc" or an object {field, order}`);
}

export function parseSort(sort: unknown): SortKey[] {
  if (sort === undefined || sort === null) return [];
  if (typeof sort === 'string') return [parseOne(sort, 0)];
  if (Array.isArray(sort)) {
    if (sort.length === 0) return [];
    if (sort.length > 8) throw new SortError('at most 8 keys');
    return sort.map((entry, i) => parseOne(entry, i));
  }
  if (typeof sort === 'object') return [parseOne(sort, 0)];
  throw new SortError('must be a string, an object or an array');
}

function keyValue(doc: DocRecord, field: string): unknown {
  return getField(doc, field);
}

function rank(v: unknown): number {
  if (v === undefined || v === null) return 4; // missing last
  if (typeof v === 'number') return 0;
  if (typeof v === 'boolean') return 1;
  if (typeof v === 'string') return 2;
  return 3;
}

/**
 * Extract the sort values once per row (Schwartzian transform). Recomputing
 * `getField` + `Date.parse` inside the comparator costs O(n log n) lookups on a
 * sorted page; this costs O(n).
 */
export function keyValues(doc: DocRecord, keys: SortKey[]): unknown[] {
  const out: unknown[] = new Array(keys.length);
  for (let i = 0; i < keys.length; i++) out[i] = keyValue(doc, keys[i].field);
  return out;
}

function coerce(v: unknown): unknown {
  // ISO date strings become epoch ms once, instead of on every comparison
  if (typeof v === 'string' && v.length >= 10 && /^\d{4}-\d{2}-\d{2}/.test(v)) {
    const t = Date.parse(v);
    if (Number.isFinite(t)) return t;
  }
  return v;
}

/** -1 / 0 / 1 over precomputed sort values. */
export function compareValues(av: unknown[], bv: unknown[], keys: SortKey[]): number {
  for (let i = 0; i < keys.length; i++) {
    const c = compareOne(coerce(av[i]), coerce(bv[i]), keys[i]);
    if (c !== 0) return c;
  }
  return 0;
}

/** -1 / 0 / 1 for one key. `coerce` runs here too, so this comparator and `compareValues` (the
 *  path a sorted search takes) rank an ISO date string against a number the same way. */
export function compareKey(a: DocRecord, b: DocRecord, key: SortKey): number {
  return compareOne(coerce(keyValue(a, key.field)), coerce(keyValue(b, key.field)), key);
}

function compareOne(va: unknown, vb: unknown, key: SortKey): number {
  const ra = rank(va);
  const rb = rank(vb);
  if (ra !== rb) return ra < rb ? -1 : 1;
  if (ra === 4) return 0;

  let c = 0;
  if (ra === 0) c = (va as number) - (vb as number);
  else if (ra === 1) c = Number(va) - Number(vb);
  else if (ra === 2) {
    const sa = va as string;
    const sb = vb as string;
    const ta = Date.parse(sa);
    const tb = Date.parse(sb);
    // two ISO-looking strings compare as time, everything else as text
    if (Number.isFinite(ta) && Number.isFinite(tb) && /\d{4}-\d{2}-\d{2}/.test(sa) && /\d{4}-\d{2}-\d{2}/.test(sb)) {
      c = ta - tb;
    } else {
      c = sa < sb ? -1 : sa > sb ? 1 : 0;
    }
  } else {
    const sa = JSON.stringify(va);
    const sb = JSON.stringify(vb);
    c = sa < sb ? -1 : sa > sb ? 1 : 0;
  }
  if (c === 0) return 0;
  const dir = key.dir === 'desc' ? -1 : 1;
  return c > 0 ? dir : -dir;
}

/** Comparator over a full sort spec; ties fall back to doc id so pages are stable. */
export function makeComparator(keys: SortKey[]): (a: DocRecord, b: DocRecord) => number {
  return (a, b) => {
    for (const key of keys) {
      const c = compareKey(a, b, key);
      if (c !== 0) return c;
    }
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  };
}
