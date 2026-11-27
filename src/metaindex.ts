/**
 * Metadata index: an inverted index over payload fields, so a filtered query can
 * jump straight to the matching rows instead of scanning every routed row and
 * evaluating the predicate on each one.
 *
 * This is the "direct jump to data" the vector side already had. Vectors jump
 * through centroids → cells → rows; metadata jumps through value → rows.
 *
 *   seg-XXXX.idx  { "v": 1,
 *                   "fields": { "lang": { "s:en": [0, 3, 7], "s:hi": [1, 2] },
 *                               "year": { "n:2024": [5, 9] } },
 *                   "ids":    { "doc-0000001": 0, "doc-0000002": 1 } }
 *
 * Only scalar values (string / number / boolean) and arrays of scalars are
 * indexed. High-cardinality fields are skipped on purpose: a posting list per
 * unique value costs more memory than the scan it saves.
 */

import type { DocRecord } from './types';

export interface SegmentIndex {
  /** field -> valueKey -> row ids (sorted ascending) */
  fields: Map<string, Map<string, Int32Array>>;
  /** doc id -> local row */
  ids: Map<string, number>;
  /** fields that were indexed, for reporting */
  indexedFields: string[];
}

export interface IndexOptions {
  /** fields to index; omit to auto-detect from the docs */
  fields?: string[];
  /** skip a field with more distinct values than this (default 2048) */
  maxDistinct?: number;
  /** skip a field whose posting entries exceed rows * this (default 3) */
  maxPostingRatio?: number;
}

/** Canonical key for a scalar value, so 2024 and "2024" never collide. */
export function valueKey(v: unknown): string | null {
  switch (typeof v) {
    case 'string':
      return `s:${v}`;
    case 'number':
      return Number.isFinite(v) ? `n:${v}` : null;
    case 'boolean':
      return `b:${v}`;
    default:
      return null;
  }
}

/** Values of one doc for one field, flattened over arrays of scalars. */
function fieldKeys(doc: DocRecord, field: string): string[] {
  const meta = doc.meta;
  if (!meta) return [];
  const raw = Object.prototype.hasOwnProperty.call(meta, field) ? meta[field] : undefined;
  if (raw === undefined || raw === null) return [];
  if (Array.isArray(raw)) {
    const out: string[] = [];
    for (const item of raw) {
      const k = valueKey(item);
      if (k !== null) out.push(k);
    }
    return out;
  }
  const k = valueKey(raw);
  return k === null ? [] : [k];
}

export function buildMetaIndex(docs: DocRecord[], opts: IndexOptions = {}): SegmentIndex {
  const maxDistinct = opts.maxDistinct ?? 2048;
  const maxPostingRatio = opts.maxPostingRatio ?? 3;
  const rows = docs.length;

  // which fields to consider
  let fields = opts.fields;
  if (!fields) {
    const seen = new Set<string>();
    for (const doc of docs) {
      if (!doc.meta) continue;
      for (const key of Object.keys(doc.meta)) seen.add(key);
    }
    fields = [...seen];
  }

  const built = new Map<string, Map<string, Int32Array>>();
  const indexedFields: string[] = [];

  for (const field of fields) {
    const buckets = new Map<string, number[]>();
    let postingEntries = 0;
    let tooWide = false;

    for (let row = 0; row < rows; row++) {
      const keys = fieldKeys(docs[row], field);
      for (const key of keys) {
        let list = buckets.get(key);
        if (!list) {
          if (buckets.size >= maxDistinct) {
            tooWide = true;
            break;
          }
          list = [];
          buckets.set(key, list);
        }
        list.push(row);
        postingEntries++;
      }
      if (tooWide) break;
      if (postingEntries > rows * maxPostingRatio) {
        tooWide = true;
        break;
      }
    }

    if (tooWide || buckets.size === 0) continue;

    const map = new Map<string, Int32Array>();
    for (const [key, list] of buckets) map.set(key, Int32Array.from(list));
    built.set(field, map);
    indexedFields.push(field);
  }

  const ids = new Map<string, number>();
  for (let row = 0; row < rows; row++) ids.set(docs[row].id, row);

  return { fields: built, ids, indexedFields };
}

/** Serialise to the sidecar's JSON shape. */
export function serializeIndex(index: SegmentIndex): string {
  const fields: Record<string, Record<string, number[]>> = {};
  for (const [field, values] of index.fields) {
    const out: Record<string, number[]> = {};
    for (const [key, rows] of values) out[key] = Array.from(rows);
    fields[field] = out;
  }
  const ids: Record<string, number> = {};
  for (const [id, row] of index.ids) ids[id] = row;
  return JSON.stringify({ v: 1, fields, ids });
}

export function parseIndex(raw: string): SegmentIndex {
  const parsed = JSON.parse(raw) as {
    fields?: Record<string, Record<string, number[]>>;
    ids?: Record<string, number>;
  };
  const fields = new Map<string, Map<string, Int32Array>>();
  for (const [field, values] of Object.entries(parsed.fields ?? {})) {
    const map = new Map<string, Int32Array>();
    for (const [key, rows] of Object.entries(values)) map.set(key, Int32Array.from(rows));
    fields.set(field, map);
  }
  const ids = new Map<string, number>();
  for (const [id, row] of Object.entries(parsed.ids ?? {})) ids.set(id, row);
  return { fields, ids, indexedFields: [...fields.keys()] };
}

/** Intersection of two ascending row-id arrays. */
export function intersectRows(a: Int32Array, b: Int32Array): Int32Array {
  const out = new Int32Array(Math.min(a.length, b.length));
  let i = 0;
  let j = 0;
  let n = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      out[n++] = a[i];
      i++;
      j++;
    } else if (a[i] < b[j]) i++;
    else j++;
  }
  return out.subarray(0, n);
}

function union(lists: Int32Array[]): Int32Array {
  if (lists.length === 0) return new Int32Array(0);
  if (lists.length === 1) return lists[0];
  const seen = new Set<number>();
  for (const list of lists) for (const row of list) seen.add(row);
  return Int32Array.from([...seen].sort((x, y) => x - y));
}

/**
 * Rows a filter can reach through the index, or null when it cannot be answered
 * from postings (a `$or`, `$not`, `$regex`, range… anything non-equality).
 *
 * Only top-level equality and `$in` / `$eq` terms are used, intersected across
 * `$and`. The caller still runs the full predicate over the returned rows, so a
 * partial plan is always safe — it just narrows the scan.
 */
export function indexCandidates(filter: Record<string, unknown> | undefined, index: SegmentIndex): Int32Array | null {
  if (!filter || index.fields.size === 0) return null;
  let plan: Int32Array | null = null;

  const term = (field: string, value: unknown): Int32Array | null => {
    const fieldMap = index.fields.get(field);
    if (!fieldMap) return null;
    if (Array.isArray(value)) {
      const lists: Int32Array[] = [];
      for (const item of value) {
        const key = valueKey(item);
        const list = key !== null ? fieldMap.get(key) : undefined;
        if (list) lists.push(list);
      }
      return lists.length > 0 ? union(lists) : new Int32Array(0);
    }
    if (value !== null && typeof value === 'object') {
      const obj = value as Record<string, unknown>;
      const eq = obj.$eq;
      const inList = obj.$in;
      const keys = Object.keys(obj);
      // only pure equality terms are answerable from postings
      if (keys.length !== 1) return null;
      if (eq !== undefined) {
        const key = valueKey(eq);
        return key !== null ? fieldMap.get(key) ?? new Int32Array(0) : null;
      }
      if (Array.isArray(inList)) {
        const lists: Int32Array[] = [];
        for (const item of inList) {
          const key = valueKey(item);
          const list = key !== null ? fieldMap.get(key) : undefined;
          if (list) lists.push(list);
        }
        return lists.length > 0 ? union(lists) : new Int32Array(0);
      }
      return null;
    }
    const key = valueKey(value);
    if (key === null) return null;
    return fieldMap.get(key) ?? new Int32Array(0);
  };

  for (const [key, value] of Object.entries(filter)) {
    if (key === '$and' && Array.isArray(value)) {
      for (const sub of value as Record<string, unknown>[]) {
        const part = indexCandidates(sub, index);
        if (part) plan = plan ? intersectRows(plan, part) : part;
      }
      continue;
    }
    if (key.startsWith('$')) continue; // $or / $nor / $not: not answerable here
    const part = term(key, value);
    if (part) plan = plan ? intersectRows(plan, part) : part;
  }

  return plan;
}

/** True when this segment can answer at least one equality term of the filter. */
export function hasUsableTerm(filter: Record<string, unknown> | undefined, index: SegmentIndex): boolean {
  return indexCandidates(filter, index) !== null;
}
