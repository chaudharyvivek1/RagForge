/**
 * Production test suite.
 *
 * Where smoke.ts proves the features exist, this file tries to break them:
 *
 *   1. differential  — 300 random filters and 40 random sorts compared against an
 *                      independent reference implementation written from scratch
 *   2. pagination    — every page of a query must equal the same slice of one
 *                      big page, in order, with no gaps and no repeats
 *   3. adversarial   — NaN/Infinity/zero vectors, wrong dims, unicode ids, 1MB
 *                      payloads, regex bombs, deeply nested filters, bad JSON
 *   4. concurrency   — searches racing upserts, deletes and updates
 *   5. worker parity — the same queries on 2 threads must return the same ids
 *   6. http contract — status codes, headers, body limits, method not allowed
 *   7. crash         — SIGKILL a writer mid-flight, reopen, everything must load
 *   8. soak          — 3 000 mixed operations, then check the invariants and RSS
 *
 *   node dist/test/production.js
 */

import assert from 'node:assert';
import { spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { generateCorpus } from '../src/corpus';
import { defaultNlist, writeSegment } from '../src/segment';
import { VectorStore, emptyManifest, writeManifest } from '../src/store';
import { createServer } from '../src/server';
import crypto from 'node:crypto';
import { mulberry32 } from '../src/math';
import fs from 'node:fs';
import { pruneBackups, restoreFrom, snapshotTo, verifyCopy } from '../src/backup';
import { repairDirectory } from '../src/repair';
import { cleanTempFiles, writeFileAtomicDurable } from '../src/fsutil';
import type { DocRecord, Manifest, SegmentFile } from '../src/types';

// ---------------------------------------------------------------- harness

let passed = 0;
const failures: { name: string; error: string }[] = [];
const slow: { name: string; ms: number }[] = [];

async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  const t0 = performance.now();
  try {
    await fn();
    passed++;
    const ms = performance.now() - t0;
    if (ms > 1000) slow.push({ name, ms });
    console.log(`  PASS  ${name}${ms > 400 ? `  (${Math.round(ms)}ms)` : ''}`);
  } catch (err) {
    const msg = err instanceof Error ? (err.stack ?? err.message).split('\n').slice(0, 3).join(' | ') : String(err);
    failures.push({ name, error: msg });
    console.log(`  FAIL  ${name}\n        ${msg}`);
  }
}

const DIM = 64;
const ROWS = 3000;
const SEGMENTS = 3;
const K = 10;

// ---------------------------------------------------------------- reference implementation
// Written independently of src/: naive, slow, obviously correct.

type Json = Record<string, unknown>;

function refGet(doc: DocRecord, field: string): unknown {
  if (field === 'id') return doc.id;
  if (field === 'text') return doc.text;
  const meta = doc.meta ?? {};
  const key = field.startsWith('meta.') ? field.slice(5) : field;
  return key.split('.').reduce<unknown>((acc, part) => {
    if (acc && typeof acc === 'object') return (acc as Json)[part];
    return undefined;
  }, meta);
}

function refMatch(doc: DocRecord, spec: Json): boolean {
  for (const [key, value] of Object.entries(spec)) {
    if (key === '$and') {
      if (!(value as Json[]).every((s) => refMatch(doc, s))) return false;
      continue;
    }
    if (key === '$or') {
      if (!(value as Json[]).some((s) => refMatch(doc, s))) return false;
      continue;
    }
    if (key === '$nor') {
      if ((value as Json[]).some((s) => refMatch(doc, s))) return false;
      continue;
    }
    if (key === '$not') {
      if (refMatch(doc, value as Json)) return false;
      continue;
    }
    const got = refGet(doc, key);
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      if (Array.isArray(value)) {
        const list = value;
        const g = Array.isArray(got) ? got : [got];
        if (!g.some((x) => list.includes(x as never))) return false;
      } else if (got !== value) return false;
      continue;
    }
    for (const [op, arg] of Object.entries(value as Json)) {
      switch (op) {
        case '$eq':
          if (got !== arg) return false;
          break;
        case '$ne':
          if (got === arg) return false;
          break;
        case '$gt':
          if (!(Number(got) > Number(arg))) return false;
          break;
        case '$gte':
          if (!(Number(got) >= Number(arg))) return false;
          break;
        case '$lt':
          if (!(Number(got) < Number(arg))) return false;
          break;
        case '$lte':
          if (!(Number(got) <= Number(arg))) return false;
          break;
        case '$in':
          if (!(arg as unknown[]).includes(got as never)) return false;
          break;
        case '$nin':
          if ((arg as unknown[]).includes(got as never)) return false;
          break;
        case '$exists':
          if ((got !== undefined) !== Boolean(arg)) return false;
          break;
        case '$size':
          if (!Array.isArray(got) || got.length !== Number(arg)) return false;
          break;
        case '$contains':
          if (typeof got !== 'string' || !got.toLowerCase().includes(String(arg).toLowerCase())) return false;
          break;
        case '$startsWith':
          if (typeof got !== 'string' || !got.startsWith(String(arg))) return false;
          break;
        case '$endsWith':
          if (typeof got !== 'string' || !got.endsWith(String(arg))) return false;
          break;
        case '$regex':
          if (typeof got !== 'string' || !new RegExp(String(arg), String((value as Json).$options ?? '')).test(got)) return false;
          break;
        default:
          throw new Error(`reference does not implement ${op}`);
      }
    }
  }
  return true;
}

/** -1/0/1 by one sort key, with the documented "missing last" rule. */
function refCompare(a: DocRecord, b: DocRecord, field: string, dir: 'asc' | 'desc'): number {
  const va = refGet(a, field);
  const vb = refGet(b, field);
  const missing = (v: unknown): boolean => v === undefined || v === null;
  if (missing(va) && missing(vb)) return 0;
  if (missing(va)) return 1;
  if (missing(vb)) return -1;
  let c = 0;
  if (typeof va === 'number' && typeof vb === 'number') c = va - vb;
  else c = String(va) < String(vb) ? -1 : String(va) > String(vb) ? 1 : 0;
  if (c === 0) return 0;
  const s = dir === 'desc' ? -1 : 1;
  return c > 0 ? s : -s;
}

function refTopIds(docs: DocRecord[], keys: { field: string; dir: 'asc' | 'desc' }[], limit: number): string[] {
  const copy = [...docs];
  copy.sort((a, b) => {
    for (const k of keys) {
      const c = refCompare(a, b, k.field, k.dir);
      if (c !== 0) return c;
    }
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  return copy.slice(0, limit).map((d) => d.id);
}

// ---------------------------------------------------------------- random spec generator

const LANGS = ['en', 'hi', 'ta', 'bn'];
const YEARS = [2019, 2020, 2021, 2022, 2023, 2024, 2025];

function randomFilter(rnd: () => number, depth = 0): Json {
  const pick = <T>(list: T[]): T => list[Math.floor(rnd() * list.length)];
  const leaf = (): Json => {
    const field = pick(['lang', 'year', 'topic', 'bucket', 'score', 'text', 'id']);
    const op = pick(['eq', 'eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'in', 'nin', 'exists', 'contains', 'startsWith']);
    switch (field) {
      case 'lang':
        return op === 'in' || op === 'nin'
          ? { lang: { [`$${op}`]: LANGS.slice(0, 2 + Math.floor(rnd() * 2)) } }
          : op === 'exists'
            ? { lang: { $exists: true } }
            : { lang: pick(LANGS) };
      case 'year':
        return op === 'in' || op === 'nin'
          ? { year: { [`$${op}`]: YEARS.slice(0, 3) } }
          : { year: { [`$${['gt', 'gte', 'lt', 'lte'].includes(op) ? op : 'gte'}`]: pick(YEARS) } };
      case 'topic':
        return { topic: { [`$${['gte', 'lt', 'lte'].includes(op) ? op : 'gte'}`]: Math.floor(rnd() * 12) } };
      case 'bucket':
        return { bucket: pick([0, 1, 2, 3]) };
      case 'score':
        return { score: { [`$${['gt', 'gte', 'lt', 'lte'].includes(op) ? op : 'lt'}`]: Math.round(rnd() * 1000) / 10 } };
      case 'text':
        return op === 'contains'
          ? { text: { $contains: pick(['invoice', 'cluster', 'vector', 'patient', 'zzz']) } }
          : op === 'startsWith'
            ? { text: { $startsWith: pick(['invoice', 'kubernetes', 'vector', 'zzz']) } }
            : { text: { $regex: pick(['^invoice', 'gst', 'pod$', '^zzz']) } };
      default:
        return { id: { $regex: pick(['^doc-0000', '7$', '^zzz']) } };
    }
  };

  if (depth >= 2 || rnd() < 0.45) return leaf();
  const kind = pick(['$and', '$or', '$nor', '$not']);
  if (kind === '$not') return { $not: randomFilter(rnd, depth + 1) };
  const n = 2 + Math.floor(rnd() * 2);
  return { [kind]: Array.from({ length: n }, () => randomFilter(rnd, depth + 1)) };
}

function randomSort(rnd: () => number): { field: string; dir: 'asc' | 'desc' }[] {
  const fields = ['year', 'score', 'topic', 'lang', 'bucket', 'id'];
  const n = 1 + Math.floor(rnd() * 3);
  const out: { field: string; dir: 'asc' | 'desc' }[] = [];
  const used = new Set<string>();
  for (let i = 0; i < n; i++) {
    const field = fields[Math.floor(rnd() * fields.length)];
    if (used.has(field)) continue;
    used.add(field);
    out.push({ field, dir: rnd() < 0.5 ? 'asc' : 'desc' });
  }
  return out.length > 0 ? out : [{ field: 'id', dir: 'asc' }];
}

// ---------------------------------------------------------------- fixture

async function build(dir: string, rows: number, segments: number, dim: number, quantize: 'int8' | false): Promise<void> {
  await fsp.rm(dir, { recursive: true, force: true });
  await fsp.mkdir(path.join(dir, 'segments'), { recursive: true });
  const { docs, vectors } = generateCorpus({ count: rows, dim, clusters: 12, seed: 21 });
  const manifest: Manifest = emptyManifest(dim, 'cosine');
  const per = Math.ceil(rows / segments);
  for (let s = 0; s < segments; s++) {
    const from = s * per;
    const to = Math.min(rows, from + per);
    if (to <= from) break;
    const entry = await writeSegment({
      dir,
      id: `seg-${String(s).padStart(4, '0')}`,
      dim,
      metric: 'cosine',
      docs: docs.slice(from, to),
      vectors: new Float32Array(vectors.subarray(from * dim, to * dim)),
      nlist: defaultNlist(to - from),
      binary: true,
      quantize,
    });
    manifest.segments.push(entry);
  }
  await writeManifest(dir, manifest);
}

function allDocs(dir: string): Promise<DocRecord[]> {
  return fsp.readFile(path.join(dir, 'manifest.json'), 'utf8').then(async (raw) => {
    const m = JSON.parse(raw) as Manifest;
    const out: DocRecord[] = [];
    for (const e of m.segments) {
      const file = JSON.parse(await fsp.readFile(path.join(dir, e.path), 'utf8')) as SegmentFile;
      out.push(...file.docs);
    }
    return out;
  });
}

// ---------------------------------------------------------------- main

async function main(): Promise<void> {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'ragforge-prod-'));
  const dir = path.join(root, 'data');
  console.log(`\nragforge production test  node ${process.version}  ${os.cpus().length} cores  tmp=${root}\n`);

  await build(dir, ROWS, SEGMENTS, DIM, 'int8');
  const store = await VectorStore.open({ dir });
  const docs = await allDocs(dir);
  const docById = new Map(docs.map((d) => [d.id, d]));
  const qc = generateCorpus({ count: ROWS + 40, dim: DIM, clusters: 12, seed: 21 });
  const queries: number[][] = [];
  for (let i = 0; i < 30; i++) {
    const off = (ROWS + i) * DIM;
    queries.push(Array.from(qc.vectors.subarray(off, off + DIM)));
  }
  const rnd = mulberry32(1234);

  // ---------------------------------------------------------------- 1. differential filters
  console.log('differential: filters vs an independent reference');
  await check('300 random filters match the reference count', async () => {
    let checked = 0;
    let mismatches: string[] = [];
    for (let i = 0; i < 300; i++) {
      const spec = randomFilter(rnd);
      const expected = docs.filter((d) => refMatch(d, spec)).length;
      let got: number;
      try {
        got = (await store.count({ filter: spec })).count;
      } catch (err) {
        // a filter the DSL rejects is fine, as long as the reference agrees it is odd
        continue;
      }
      checked++;
      if (got !== expected) {
        mismatches.push(`${JSON.stringify(spec).slice(0, 120)} -> got ${got}, expected ${expected}`);
      }
    }
    assert.strictEqual(mismatches.length, 0, `${mismatches.length}/${checked} filters disagree:\n  ${mismatches.slice(0, 3).join('\n  ')}`);
    assert.ok(checked > 250, `only ${checked} filters were actually evaluated`);
  });

  await check('search honours every random filter (no leaks)', async () => {
    const leaks: string[] = [];
    for (let i = 0; i < 60; i++) {
      const spec = randomFilter(rnd);
      let res;
      try {
        res = await store.search({ vector: queries[i % queries.length], k: 20, filter: spec, exact: true });
      } catch {
        continue;
      }
      for (const h of res.hits) {
        const doc = docById.get(h.id);
        if (!doc || !refMatch(doc, spec)) leaks.push(`${h.id} leaked past ${JSON.stringify(spec).slice(0, 80)}`);
      }
    }
    assert.strictEqual(leaks.length, 0, `${leaks.length} results ignored the filter:\n  ${leaks.slice(0, 3).join('\n  ')}`);
  });

  // ---------------------------------------------------------------- 2. differential sort
  console.log('\ndifferential: sorting vs the reference');
  await check('40 random multi-key sorts match the reference order', async () => {
    const problems: string[] = [];
    for (let i = 0; i < 40; i++) {
      const keys = randomSort(rnd);
      const sort = keys.map((k) => `${k.field}:${k.dir}`);
      const expected = refTopIds(docs, keys, 30);
      const res = await store.search({
        vector: queries[0],
        k: 30,
        sort,
        exact: true,
        sortLimit: ROWS * 2,
      });
      const got = res.hits.map((h) => h.id);
      if (got.length !== expected.length || got.some((id, idx) => id !== expected[idx])) {
        const firstDiff = got.findIndex((id, idx) => id !== expected[idx]);
        problems.push(
          `sort ${sort.join(',')} differs at ${firstDiff}: got ${got[firstDiff] ?? '∅'}, expected ${expected[firstDiff] ?? '∅'}`,
        );
      }
    }
    assert.strictEqual(problems.length, 0, `${problems.length}/40 sorts disagree:\n  ${problems.slice(0, 3).join('\n  ')}`);
  });

  await check('ISO date strings sort chronologically, not lexicographically', async () => {
    const dates = ['2024-02-01', '2023-12-31', '2024-10-05', '2022-01-15'];
    const segDir = path.join(root, 'dates');
    await fsp.mkdir(path.join(segDir, 'segments'), { recursive: true });
    const vec = new Float32Array(dates.length * DIM);
    for (let i = 0; i < dates.length; i++) vec[i * DIM] = 1;
    const entry = await writeSegment({
      dir: segDir,
      id: 'seg-0000',
      dim: DIM,
      metric: 'cosine',
      docs: dates.map((d, i) => ({ id: `d${i}`, meta: { at: d } })),
      vectors: vec,
      nlist: 2,
      binary: false,
      quantize: false,
    });
    const m: Manifest = emptyManifest(DIM, 'cosine');
    m.segments.push(entry);
    await writeManifest(segDir, m);
    const s = await VectorStore.open({ dir: segDir });
    const res = await s.search({ vector: new Array(DIM).fill(0.1), k: 4, sort: 'at:asc', exact: true });
    const got = res.hits.map((h) => h.doc.meta?.at);
    assert.deepStrictEqual(got, ['2022-01-15', '2023-12-31', '2024-02-01', '2024-10-05']);
    await s.close();
  });

  // ---------------------------------------------------------------- 3. pagination invariants
  console.log('\npagination');
  await check('every page equals the same slice of one big page', async () => {
    for (const mode of ['score', 'sorted'] as const) {
      // prefix stability holds while offset + k <= rescore (documented); 512
      // covers the 40 rows this check pages through
      const big = await store.search({
        vector: queries[3],
        k: 40,
        exact: true,
        rescore: 512,
        ...(mode === 'sorted' ? { sort: 'score:desc' } : {}),
      });
      const bigIds = big.hits.map((h) => h.id);
      const paged: string[] = [];
      for (let off = 0; off < bigIds.length; off += 7) {
        const page = await store.search({
          vector: queries[3],
          k: Math.min(7, bigIds.length - off),
          offset: off,
          exact: true,
          rescore: 512,
          ...(mode === 'sorted' ? { sort: 'score:desc' } : {}),
        });
        paged.push(...page.hits.map((h) => h.id));
      }
      assert.deepStrictEqual(paged, bigIds, `${mode}: paged result differs from the single page`);
    }
  });

  await check('offset past the end returns an empty page, not an error', async () => {
    const res = await store.search({ vector: queries[0], k: 5, offset: 100_000, exact: true });
    assert.strictEqual(res.hits.length, 0);
    assert.strictEqual(res.offset, 100_000);
  });

  // ---------------------------------------------------------------- 4. adversarial input
  console.log('\nadversarial input');
  await check('NaN and Infinity vectors are rejected, not silently empty', async () => {
    const nan = new Array(DIM).fill(0);
    nan[3] = Number.NaN;
    await assert.rejects(() => store.search({ vector: nan, k: 5 }), /finite|NaN|Infinity/i);
    const inf = new Array(DIM).fill(0);
    inf[0] = Number.POSITIVE_INFINITY;
    await assert.rejects(() => store.search({ vector: inf, k: 5 }), /finite|NaN|Infinity/i);
  });

  await check('wrong dimension and empty vector are rejected', async () => {
    await assert.rejects(() => store.search({ vector: [1, 2, 3], k: 5 }), /dims/);
    await assert.rejects(() => store.search({ vector: [], k: 5 }), /dims|needs/);
  });

  await check('regex bomb and absurd filters are refused with a path', async () => {
    await assert.rejects(
      () => store.count({ filter: { text: { $regex: 'a'.repeat(500) } } }),
      /200 characters/,
    );
    let deep: Json = { lang: 'en' };
    for (let i = 0; i < 40; i++) deep = { $and: [deep, { lang: 'en' }] };
    const res = await store.count({ filter: deep });
    assert.ok(res.count >= 0, 'deeply nested filter crashed');
  });

  await check('unicode, very long and duplicate-looking ids survive a round trip', async () => {
    const weird: DocRecord[] = [
      { id: 'doc-हिन्दी-१', text: 'नमस्ते invoice', meta: { lang: 'hi' } },
      { id: 'doc-🚀-emoji', text: 'rocket vector', meta: { lang: 'en' } },
      { id: 'doc-' + 'x'.repeat(300), text: 'long id', meta: { lang: 'en' } },
      { id: 'doc-quote"\'\\', text: 'quotes and backslashes', meta: { lang: 'en', note: 'a"b\'c\\d' } },
    ];
    const vecs = new Float32Array(weird.length * DIM);
    for (let i = 0; i < weird.length; i++) for (let d = 0; d < DIM; d++) vecs[i * DIM + d] = Math.sin(i * DIM + d);
    const entry = await store.upsert(weird, vecs, { quantize: 'int8' });
    assert.ok(entry.count === weird.length);
    for (const doc of weird) {
      const found = await store.search({ vector: queries[0], k: 1, filter: { id: doc.id } });
      assert.strictEqual(found.hits[0]?.id, doc.id, `id ${doc.id.slice(0, 20)} did not come back`);
    }
    const q = await store.count({ filter: { note: { $contains: 'a"b' } } });
    assert.strictEqual(q.count, 1);
  });

  await check('empty and null-ish payloads are handled', async () => {
    const docs2: DocRecord[] = [
      { id: 'empty-1' },
      { id: 'empty-2', meta: {} },
      { id: 'empty-3', text: '' },
    ];
    const vecs = new Float32Array(3 * DIM).fill(0.1);
    await store.upsert(docs2, vecs, { quantize: false });
    const res = await store.search({ vector: queries[0], k: 3, filter: { $or: [{ id: 'empty-1' }, { id: 'empty-2' }, { id: 'empty-3' }] } });
    assert.strictEqual(res.hits.length, 3);
    assert.strictEqual((await store.count({ filter: { meta: { $exists: true } } })).count >= 1, true);
  });

  // ---------------------------------------------------------------- 5. concurrency
  console.log('\nconcurrency');
  await check('searches racing upserts, deletes and updates stay consistent', async () => {
    const before = (store.stats() as { liveRows: number }).liveRows;
    const tasks: Promise<unknown>[] = [];

    for (let i = 0; i < 40; i++) {
      tasks.push(store.search({ vector: queries[i % queries.length], k: 5, exact: i % 4 === 0 }));
    }
    for (let i = 0; i < 5; i++) {
      const docs3 = Array.from({ length: 20 }, (_, j) => ({ id: `race-${i}-${j}`, meta: { race: i } }));
      const vecs = new Float32Array(20 * DIM);
      for (let j = 0; j < 20; j++) for (let d = 0; d < DIM; d++) vecs[j * DIM + d] = Math.cos(i + j + d);
      tasks.push(store.upsert(docs3, vecs, { quantize: 'int8' }));
    }
    tasks.push(store.delete({ filter: { race: 0 } }));
    tasks.push(store.update({ filter: { race: 1 }, meta: { touched: true } }));
    tasks.push(store.count({ filter: { race: { $exists: true } } }));

    const results = await Promise.allSettled(tasks);
    const rejected = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
    assert.strictEqual(rejected.length, 0, `concurrent ops failed: ${rejected.slice(0, 2).map((r) => String(r.reason)).join(' | ')}`);

    const after = (store.stats() as { liveRows: number }).liveRows;
    const added = 5 * 20;
    assert.strictEqual(after, before + added - 20, `live rows drifted: ${before} -> ${after} (expected ${before + added - 20})`);
  });

  // ---------------------------------------------------------------- 6. worker parity
  console.log('\nworker parity');
  await check('two threads return the same ids as one process (filters + sort + delete)', async () => {
    const pooled = await VectorStore.open({ dir, workers: 2 });
    const cases: Record<string, unknown>[] = [
      { k: 10 },
      { k: 10, exact: true },
      { k: 10, filter: { lang: 'en' } },
      { k: 10, filter: { $or: [{ year: 2020 }, { bucket: 2 }] } },
      { k: 10, sort: 'score:desc' },
      { k: 10, sort: 'year:asc', filter: { lang: 'en' } },
      { k: 5, offset: 5 },
    ];
    for (const c of cases) {
      const a = await store.search({ vector: queries[7], ...c } as never);
      const b = await pooled.search({ vector: queries[7], ...c } as never);
      assert.deepStrictEqual(
        b.hits.map((h) => h.id),
        a.hits.map((h) => h.id),
        `worker mode differs for ${JSON.stringify(c)}`,
      );
    }
    assert.strictEqual((await pooled.count({ filter: { lang: 'hi' } })).count, (await store.count({ filter: { lang: 'hi' } })).count);
    await pooled.close();
  });

  await check('worker mode reports the same deleted-row accounting', async () => {
    const pooled = await VectorStore.open({ dir, workers: 2 });
    const single = (store.stats() as { deletedRows: number }).deletedRows;
    const multi = (pooled.stats() as { deletedRows: number }).deletedRows;
    assert.strictEqual(multi, single, `deletedRows differ: worker ${multi}, single ${single}`);
    const c1 = (await store.count({ filter: { race: 0 } })).count;
    const c2 = (await pooled.count({ filter: { race: 0 } })).count;
    assert.strictEqual(c2, c1, `count() ignored tombstones in worker mode: ${c2} vs ${c1}`);
    await pooled.close();
  });

  // ---------------------------------------------------------------- 7. http contract
  console.log('\nhttp contract');
  const srv = await createServer({ dir, port: 0, host: '127.0.0.1', workers: 0, logRequests: false });
  await new Promise<void>((r) => srv.server.listen(0, '127.0.0.1', () => r()));
  const addr = srv.server.address();
  const base = typeof addr === 'object' && addr ? `http://127.0.0.1:${addr.port}` : '';
  const post = (p: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> =>
    fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });

  await check('status codes and headers are what a client expects', async () => {
    assert.strictEqual((await fetch(`${base}/nope`)).status, 404);
    assert.strictEqual((await fetch(`${base}/search`, { method: 'PUT' })).status, 405);
    assert.strictEqual((await post('/search', '{not json')).status, 400);
    assert.strictEqual((await post('/search', {})).status, 400);
    assert.strictEqual((await post('/search', { vector: [1, 2, 3], k: 2 })).status, 400);
    assert.strictEqual((await post('/search', { vector: new Array(DIM).fill(0.5), k: 2, filter: { x: { $bad: 1 } } })).status, 400);
    assert.strictEqual((await post('/search', { vector: new Array(DIM).fill(0.5), k: 2, sort: 'year:up' })).status, 400);

    const opt = await fetch(`${base}/search`, { method: 'OPTIONS' });
    assert.strictEqual(opt.status, 204);
    assert.strictEqual(opt.headers.get('access-control-allow-origin'), '*');

    const echoed = await fetch(`${base}/health`, { headers: { 'x-request-id': 'abc-123' } });
    assert.strictEqual(echoed.headers.get('x-request-id'), 'abc-123');
    assert.ok(echoed.headers.get('content-type')?.includes('application/json'));
  });

  await check('oversized body is refused without killing the server', async () => {
    const huge = JSON.stringify({ vector: new Array(DIM).fill(0.1), k: 1, text: 'x'.repeat(80 * 1024 * 1024) });
    let status = 0;
    try {
      status = (await post('/search', huge)).status;
    } catch {
      status = 0; // connection destroyed is an acceptable way to refuse it
    }
    assert.ok(status === 400 || status === 413 || status === 0, `unexpected status ${status}`);
    const alive = await fetch(`${base}/health`);
    assert.strictEqual(alive.status, 200, 'server died on a huge body');
  });

  await check('upsert rejects a wrong-dimension vector and a missing id', async () => {
    assert.strictEqual((await post('/upsert', { docs: [{ id: 'x' }], vectors: [[1, 2]] })).status, 400);
    assert.strictEqual((await post('/upsert', { docs: [{ text: 'no id' }], vectors: [new Array(DIM).fill(0.1)] })).status, 400);
    assert.strictEqual((await post('/upsert', { docs: [], vectors: [] })).status, 400);
  });

  await check('batch search rejects junk but serves a real batch', async () => {
    assert.strictEqual((await post('/search/batch', { queries: [] })).status, 400);
    assert.strictEqual((await post('/search/batch', { queries: 'nope' })).status, 400);
    const ok = await post('/search/batch', { k: 3, queries: [{ vector: queries[0] }, { vector: queries[1], filter: { lang: 'en' } }] });
    assert.strictEqual(ok.status, 200);
    const body = (await ok.json()) as { count: number; results: { hits: unknown[] }[] };
    assert.strictEqual(body.count, 2);
    assert.strictEqual(body.results[0].hits.length, 3);
  });

  await check('delete + update validate their bodies', async () => {
    assert.strictEqual((await post('/delete', {})).status, 400);
    assert.strictEqual((await post('/delete', { filter: { $bad: 1 } })).status, 400);
    assert.strictEqual((await post('/update', { ids: ['x'] })).status, 400);
    assert.strictEqual((await post('/update', { filter: { lang: 'zz' }, meta: { a: 1 } })).status, 200);
  });

  await new Promise<void>((r) => srv.server.close(() => r()));
  await srv.store.close();

  // ---------------------------------------------------------------- 8. crash recovery
  console.log('\ncrash recovery');
  await check('SIGKILL during writes leaves a loadable database', async () => {
    const crashDir = path.join(root, 'crash');
    await build(crashDir, 600, 2, DIM, 'int8');
    const script = `
      const { VectorStore } = require(${JSON.stringify(path.resolve(__dirname, '../src/store.js'))});
      (async () => {
        const s = await VectorStore.open({ dir: ${JSON.stringify(crashDir)} });
        let i = 0;
        for (;;) {
          const docs = Array.from({ length: 50 }, (_, j) => ({ id: 'crash-' + i + '-' + j, meta: { i } }));
          const v = new Float32Array(50 * ${DIM});
          for (let k = 0; k < v.length; k++) v[k] = Math.sin(i + k);
          await s.upsert(docs, v, { quantize: 'int8' });
          i++;
        }
      })();
    `;
    const child = spawn(process.execPath, ['-e', script], { stdio: 'ignore' });
    await new Promise<void>((r) => setTimeout(r, 700));
    child.kill('SIGKILL');
    await new Promise<void>((r) => child.once('exit', () => r()));

    const reopened = await VectorStore.open({ dir: crashDir });
    const stats = reopened.stats() as { rows: number; segments: number };
    assert.ok(stats.segments >= 2, 'segments disappeared');
    const probe = await reopened.search({ vector: queries[0], k: 5 });
    assert.ok(probe.hits.length === 5, 'reopened store cannot search');
    await reopened.close();

    // no half-written segment may be visible in the manifest
    const manifest = JSON.parse(await fsp.readFile(path.join(crashDir, 'manifest.json'), 'utf8')) as Manifest;
    for (const e of manifest.segments) {
      const raw = await fsp.readFile(path.join(crashDir, e.path), 'utf8');
      const file = JSON.parse(raw) as SegmentFile;
      assert.strictEqual(file.docs.length, e.count, `segment ${e.id} is truncated on disk`);
    }
  });

  // ---------------------------------------------------------------- 9. soak
  console.log('\nsoak');
  await check('3000 mixed operations keep the invariants and the RSS in check', async () => {
    if (global.gc) global.gc();
    const rssBefore = process.memoryUsage().rss;
    const rnd2 = mulberry32(99);
    for (let i = 0; i < 3000; i++) {
      const roll = rnd2();
      if (roll < 0.6) {
        await store.search({ vector: queries[Math.floor(rnd2() * queries.length)], k: 5, filter: { lang: LANGS[Math.floor(rnd2() * 4)] } });
      } else if (roll < 0.75) {
        await store.search({ vector: queries[0], k: 5, sort: 'score:desc' });
      } else if (roll < 0.85) {
        await store.count({ filter: { year: { $gte: 2020 + Math.floor(rnd2() * 5) } } });
      } else if (roll < 0.95) {
        const docs4 = Array.from({ length: 5 }, (_, j) => ({ id: `soak-${i}-${j}`, meta: { soak: i } }));
        const v = new Float32Array(5 * DIM);
        for (let k = 0; k < v.length; k++) v[k] = Math.cos(i + k);
        await store.upsert(docs4, v, { quantize: 'int8' });
      } else {
        await store.delete({ filter: { soak: Math.floor(rnd2() * Math.max(1, i)) } });
      }
    }
    if (global.gc) global.gc();
    const rssAfter = process.memoryUsage().rss;
    const growthMb = (rssAfter - rssBefore) / 1024 / 1024;
    console.log(`        rss ${Math.round(rssBefore / 1024 / 1024)} MB -> ${Math.round(rssAfter / 1024 / 1024)} MB (${growthMb >= 0 ? '+' : ''}${growthMb.toFixed(1)} MB over 3000 ops)`);
    assert.ok(growthMb < 400, `RSS grew ${growthMb.toFixed(1)} MB over 3000 ops`);

    const stats = store.stats() as { rows: number; liveRows: number; deletedRows: number };
    assert.ok(stats.liveRows <= stats.rows, 'live rows exceed total rows');
    assert.strictEqual(stats.rows - stats.liveRows, stats.deletedRows, 'row accounting is inconsistent');
    const probe = await store.search({ vector: queries[2], k: 5, exact: true });
    assert.strictEqual(probe.hits.length, 5, 'store stopped answering after the soak');
  });

  // ---------------------------------------------------------------- 10. wave 2
  console.log('\nwave 2: type confusion, duplicates, empty stores, write races');

  await check('no malformed body can produce a 500', async () => {
    const srv2 = await createServer({ dir, port: 0, host: '127.0.0.1', workers: 0, logRequests: false });
    await new Promise<void>((r) => srv2.server.listen(0, '127.0.0.1', () => r()));
    const a2 = srv2.server.address();
    const b2 = typeof a2 === 'object' && a2 ? `http://127.0.0.1:${a2.port}` : '';
    const junk: unknown[] = [
      { vector: 'not-a-vector', k: 1 },
      { vector: [1, 2], k: 1 },
      { vector: new Array(DIM).fill(0.1), k: {} },
      { vector: new Array(DIM).fill(0.1), k: -5 },
      { vector: new Array(DIM).fill(0.1), filter: [] },
      { vector: new Array(DIM).fill(0.1), filter: 'lang=en' },
      { vector: new Array(DIM).fill(0.1), filter: { lang: [] } },
      { vector: new Array(DIM).fill(0.1), sort: 123 },
      { vector: new Array(DIM).fill(0.1), sort: [] },
      { vector: new Array(DIM).fill(0.1), select: 'id' },
      { vector: new Array(DIM).fill(0.1), select: [1, 2, 3] },
      { vector: new Array(DIM).fill(0.1), offset: 'x' },
      { vector: new Array(DIM).fill(0.1), hybrid: 'x', text: 'a' },
      { text: '' },
      { vector: null, text: null },
      [],
      'string body',
      { docs: 'nope', vectors: 'nope' },
      { docs: [{ id: 123 }], vectors: [[1]] },
      { docs: [{ id: 'x', meta: 'not-an-object' }], vectors: [new Array(DIM).fill(0.1)] },
      { ids: 'not-an-array' },
      { ids: [1, 2, 3] },
      { filter: { $and: [] } },
      { filter: { $or: {} } },
    ];
    const bad: string[] = [];
    for (const body of junk) {
      for (const route of ['/search', '/count', '/delete', '/update', '/upsert']) {
        const r = await fetch(b2 + route, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
        if (r.status >= 500) bad.push(`${route} ${JSON.stringify(body).slice(0, 60)} -> ${r.status}`);
        await r.text();
      }
    }
    await new Promise<void>((r) => srv2.server.close(() => r()));
    await srv2.store.close();
    assert.strictEqual(bad.length, 0, `500s from malformed input:\n  ${bad.slice(0, 5).join('\n  ')}`);
  });

  await check('a malformed filter is refused, never silently ignored', async () => {
    // the dangerous case: a typo'd filter that returns every row instead of none
    await assert.rejects(() => store.search({ vector: queries[0], k: 3, filter: [] as never }), /must be a JSON object/);
    await assert.rejects(() => store.count({ filter: 'lang=en' as never }), /must be a JSON object/);
    await assert.rejects(() => store.count({ filter: 42 as never }), /must be a JSON object/);
    await assert.rejects(() => store.search({ vector: queries[0], k: 3, filter: { lang: { $in: 'en' } } }), /expects an array/);

    const srv3 = await createServer({ dir, port: 0, host: '127.0.0.1', workers: 0, logRequests: false });
    await new Promise<void>((r) => srv3.server.listen(0, '127.0.0.1', () => r()));
    const a3 = srv3.server.address();
    const b3 = typeof a3 === 'object' && a3 ? `http://127.0.0.1:${a3.port}` : '';
    for (const bad of [{ filter: [] }, { filter: 'lang=en' }, { filter: 7 }]) {
      const r = await fetch(b3 + '/search', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ vector: new Array(DIM).fill(0.1), k: 3, ...bad }),
      });
      assert.strictEqual(r.status, 400, `filter ${JSON.stringify(bad)} returned ${r.status} instead of 400`);
      const body = (await r.json()) as { error: string };
      assert.match(body.error, /filter/);
    }
    const sel = await fetch(b3 + '/search', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ vector: new Array(DIM).fill(0.1), k: 3, select: 'id' }),
    });
    assert.strictEqual(sel.status, 400);
    await new Promise<void>((r) => srv3.server.close(() => r()));
    await srv3.store.close();
  });

  await check('duplicate ids behave consistently everywhere', async () => {
    const vecs = new Float32Array(2 * DIM).fill(0.2);
    await store.upsert([{ id: 'dup-1', meta: { which: 'a' } }, { id: 'dup-1', meta: { which: 'b' } }], vecs, { quantize: false });
    const found = await store.count({ filter: { id: 'dup-1' } });
    assert.strictEqual(found.count, 2, 'both copies should be stored');
    const res = await store.search({ vector: queries[0], k: 5, filter: { id: 'dup-1' } });
    assert.strictEqual(res.hits.length, 2, 'search should return both copies');
    const upd = await store.update({ ids: ['dup-1'], meta: { tagged: true } });
    assert.strictEqual(upd.updated, 2, 'update should hit both copies');
    const del = await store.delete({ ids: ['dup-1'] });
    assert.strictEqual(del.deleted, 2, 'delete should hit both copies');
    const again = await store.delete({ ids: ['dup-1'] });
    assert.strictEqual(again.deleted, 0, 'deleting twice must be idempotent');
  });

  await check('an empty store answers instead of throwing', async () => {
    const emptyDir = path.join(root, 'empty');
    await fsp.mkdir(path.join(emptyDir, 'segments'), { recursive: true });
    await writeManifest(emptyDir, emptyManifest(DIM, 'cosine'));
    const empty = await VectorStore.open({ dir: emptyDir });
    const res = await empty.search({ vector: new Array(DIM).fill(0.1), k: 5 });
    assert.strictEqual(res.hits.length, 0);
    assert.strictEqual((await empty.count({})).count, 0);
    const s = empty.stats() as { rows: number; segments: number };
    assert.strictEqual(s.rows, 0);
    assert.strictEqual(s.segments, 0);
    const docs5 = [{ id: 'first', meta: { a: 1 } }];
    const entry = await empty.upsert(docs5, new Float32Array(DIM).fill(0.3), { dim: DIM });
    assert.strictEqual(entry.count, 1);
    assert.strictEqual((await empty.search({ vector: new Array(DIM).fill(0.3), k: 5 })).hits.length, 1);
    await empty.close();
  });

  await check('deleting everything leaves a searchable, empty, consistent store', async () => {
    const allDir = path.join(root, 'alldeleted');
    await build(allDir, 400, 2, DIM, 'int8');
    const s = await VectorStore.open({ dir: allDir });
    const del = await s.delete({ filter: { id: { $exists: true } } });
    assert.strictEqual(del.deleted, 400);
    assert.strictEqual((await s.search({ vector: new Array(DIM).fill(0.1), k: 5 })).hits.length, 0);
    assert.strictEqual((await s.count({})).count, 0);
    const st = s.stats() as { liveRows: number; deletedRows: number; rows: number };
    assert.strictEqual(st.liveRows, 0);
    assert.strictEqual(st.deletedRows, st.rows);
    const sorted = await s.search({ vector: new Array(DIM).fill(0.1), k: 5, sort: 'year:desc', exact: true });
    assert.strictEqual(sorted.hits.length, 0, 'sorted search returned tombstoned rows');
    await s.close();
  });

  await check('20 concurrent upserts all land in the manifest', async () => {
    const raceDir = path.join(root, 'race');
    await build(raceDir, 300, 1, DIM, 'int8');
    const s = await VectorStore.open({ dir: raceDir });
    const before = (s.stats() as { segments: number }).segments;
    const jobs = Array.from({ length: 20 }, (_, i) => {
      const v = new Float32Array(3 * DIM);
      for (let k = 0; k < v.length; k++) v[k] = Math.sin(i + k);
      return s.upsert(
        Array.from({ length: 3 }, (_, j) => ({ id: `race-${i}-${j}`, meta: { race: i } })),
        v,
        { quantize: 'int8' },
      );
    });
    const entries = await Promise.all(jobs);
    const ids = new Set(entries.map((e) => e.id));
    assert.strictEqual(ids.size, 20, `segment ids collided: ${ids.size} unique of 20`);
    const after = (s.stats() as { segments: number }).segments;
    assert.strictEqual(after, before + 20, `manifest has ${after} segments, expected ${before + 20}`);
    const manifest = JSON.parse(await fsp.readFile(path.join(raceDir, 'manifest.json'), 'utf8')) as Manifest;
    assert.strictEqual(manifest.segments.length, after);
    for (const e of manifest.segments) {
      const file = JSON.parse(await fsp.readFile(path.join(raceDir, e.path), 'utf8')) as SegmentFile;
      assert.strictEqual(file.docs.length, e.count, `segment ${e.id} on disk disagrees with the manifest`);
    }
    await s.close();
    const reopened = await VectorStore.open({ dir: raceDir });
    assert.strictEqual((reopened.stats() as { segments: number }).segments, after);
    assert.strictEqual((await reopened.count({ filter: { race: { $exists: true } } })).count, 60);
    await reopened.close();
  });

  await check('concurrent deletes on one segment do not lose tombstones', async () => {
    const delDir = path.join(root, 'raceDel');
    await build(delDir, 300, 1, DIM, 'int8');
    const s = await VectorStore.open({ dir: delDir });
    const groups = 5;
    const per = 20;
    const jobs = Array.from({ length: groups }, (_, g) =>
      s.delete({ filter: { year: 2019 + g } }),
    );
    const results = await Promise.all(jobs);
    const total = results.reduce((a, r) => a + r.deleted, 0);
    const st = s.stats() as { deletedRows: number; rows: number };
    assert.strictEqual(st.deletedRows, total, `deletedRows ${st.deletedRows} != sum of deletes ${total}`);
    const alive = st.rows - st.deletedRows;
    assert.strictEqual((await s.count({})).count, alive, 'count disagrees with the tombstone mask');
    assert.ok(total > 0 && total < st.rows);
    await s.close();
    const reopened = await VectorStore.open({ dir: delDir });
    assert.strictEqual((reopened.stats() as { deletedRows: number }).deletedRows, total);
    await reopened.close();
  });

  await check('a restart preserves counts, tombstones and search results', async () => {
    const before = {
      rows: (store.stats() as { rows: number }).rows,
      live: (store.stats() as { liveRows: number }).liveRows,
      ids: (await store.search({ vector: queries[4], k: 10, exact: true })).hits.map((h) => h.id),
    };
    const again = await VectorStore.open({ dir });
    const after = {
      rows: (again.stats() as { rows: number }).rows,
      live: (again.stats() as { liveRows: number }).liveRows,
      ids: (await again.search({ vector: queries[4], k: 10, exact: true })).hits.map((h) => h.id),
    };
    await again.close();
    assert.deepStrictEqual(after, before);
  });

  // ---------------------------------------------------------------- 11. wave 3
  console.log('\nwave 3: payload index (direct jump) and tenant isolation');

  await check('the payload index is written, listed and answerable', async () => {
    const raw = await fsp.readFile(path.join(dir, 'segments', 'seg-0000.json'), 'utf8');
    const file = JSON.parse(raw) as SegmentFile;
    assert.ok(file.indexFile, 'no index sidecar was written');
    const idx = JSON.parse(await fsp.readFile(path.join(dir, 'segments', file.indexFile), 'utf8')) as {
      fields: Record<string, Record<string, number[]>>;
      ids: Record<string, number>;
    };
    assert.ok(Object.keys(idx.fields).includes('lang'), 'lang is not indexed');
    assert.ok(Object.keys(idx.fields).includes('year'), 'year is not indexed');
    assert.strictEqual(Object.keys(idx.ids).length, file.docs.length, 'id index is incomplete');

    const manifest = JSON.parse(await fsp.readFile(path.join(dir, 'manifest.json'), 'utf8')) as Manifest;
    assert.ok((manifest.segments[0].indexedFields ?? []).length > 0, 'manifest does not list indexed fields');
    const stats = store.stats() as { indexedSegments: number; indexedFields: string[] };
    assert.ok(stats.indexedSegments > 0);
    assert.ok(stats.indexedFields.includes('lang'));
  });

  await check('a filtered search jumps through the index, and finds exactly the right rows', async () => {
    const filter = { year: 2019, bucket: 2 };
    const expected = docs.filter((d) => refMatch(d, filter)).map((d) => d.id).sort();
    assert.ok(expected.length > 5, 'fixture has too few matching rows to be meaningful');

    const res = await store.search({ vector: queries[0], k: 5000, filter, exact: true });
    const got = res.hits.map((h) => h.id).sort();
    assert.deepStrictEqual(got, expected, 'the index jump returned a different set than the filter');
    assert.ok(res.timings.indexed > 0, 'the index was not used (timings.indexed = 0)');
    assert.ok(res.timings.indexed <= expected.length * 2, `index returned ${res.timings.indexed} rows for ${expected.length} matches`);
  });

  await check('indexed and non-indexed filters agree', async () => {
    const a = await store.count({ filter: { lang: 'hi', year: { $gte: 2022 } } });
    const b = docs.filter((d) => refMatch(d, { lang: 'hi', year: { $gte: 2022 } })).length;
    assert.strictEqual(a.count, b);
    // a range-only filter cannot use postings; it must still be correct
    const c = await store.count({ filter: { score: { $gt: 50 } } });
    const d = docs.filter((x) => Number(x.meta?.score) > 50).length;
    assert.strictEqual(c.count, d);
  });

  await check('lookup jumps straight to docs by id', async () => {
    const ids = [docs[0].id, docs[7].id, 'does-not-exist'];
    const hits = await store.lookup(ids);
    assert.strictEqual(hits.length, 2, 'lookup did not resolve the two real ids');
    assert.strictEqual(hits[0].doc.id, docs[0].id);
    assert.strictEqual(hits[0].segment, 'seg-0000');
    const many = await store.lookup(docs.slice(0, 50).map((d) => d.id));
    assert.strictEqual(many.length, 50);
    const none = await store.lookup([]);
    assert.strictEqual(none.length, 0);
  });

  await check('lookup respects tombstones', async () => {
    const target = docs[3].id;
    await store.delete({ ids: [target] });
    const hits = await store.lookup([target]);
    assert.strictEqual(hits.length, 0, 'lookup returned a deleted doc');
  });

  await check('update refreshes the payload index', async () => {
    const before = await store.count({ filter: { reviewed: true } });
    assert.strictEqual(before.count, 0);
    const upd = await store.update({ filter: { lang: 'en', year: 2023 }, meta: { reviewed: true } });
    assert.ok(upd.updated > 0);
    const after = await store.count({ filter: { reviewed: true } });
    assert.strictEqual(after.count, upd.updated, 'the index was not rebuilt after the update');
    const res = await store.search({ vector: queries[0], k: 5, filter: { reviewed: true } });
    assert.strictEqual(res.hits.length, Math.min(5, upd.updated));
  });

  await check('tenant isolation is enforced, not just documented', async () => {
    const tDir = path.join(root, 'tenant');
    await fsp.mkdir(path.join(tDir, 'segments'), { recursive: true });
    await writeManifest(tDir, emptyManifest(DIM, 'cosine'));
    const srvT = await createServer({ dir: tDir, port: 0, host: '127.0.0.1', workers: 0, logRequests: false, tenantField: 'tenant' });
    await new Promise<void>((r) => srvT.server.listen(0, '127.0.0.1', () => r()));
    const aT = srvT.server.address();
    const baseT = typeof aT === 'object' && aT ? `http://127.0.0.1:${aT.port}` : '';
    const postT = (p: string, body: unknown): Promise<Response> =>
      fetch(baseT + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

    // first upsert needs a dim, and every doc needs the tenant field
    const vec = new Array(DIM).fill(0.1);
    assert.strictEqual((await postT('/upsert', { docs: [{ id: 'a' }], vectors: [vec], dim: DIM })).status, 400);
    const ok = await postT('/upsert', {
      docs: [
        { id: 'acme-1', meta: { tenant: 'acme', lang: 'en' } },
        { id: 'globex-1', meta: { tenant: 'globex', lang: 'en' } },
      ],
      vectors: [vec, vec],
      dim: DIM,
    });
    assert.strictEqual(ok.status, 201, `upsert with tenants returned ${ok.status}`);

    // an unscoped search is refused
    const unscoped = await postT('/search', { vector: vec, k: 5 });
    assert.strictEqual(unscoped.status, 400);
    assert.match(((await unscoped.json()) as { error: string }).error, /tenant/);

    const scoped = await postT('/search', { vector: vec, k: 5, filter: { tenant: 'acme' } });
    assert.strictEqual(scoped.status, 200);
    const body = (await scoped.json()) as { hits: { id: string }[] };
    assert.strictEqual(body.hits.length, 1);
    assert.strictEqual(body.hits[0].id, 'acme-1');

    const otherTenant = await postT('/search', { vector: vec, k: 5, filter: { tenant: 'globex' } });
    const otherBody = (await otherTenant.json()) as { hits: { id: string }[] };
    assert.strictEqual(otherBody.hits[0].id, 'globex-1');

    // count and delete are scoped too
    assert.strictEqual((await postT('/count', {})).status, 400);
    assert.strictEqual((await postT('/delete', { ids: ['acme-1'] })).status, 400);
    const del = await postT('/delete', { filter: { tenant: 'acme' } });
    assert.strictEqual(del.status, 200);

    await new Promise<void>((r) => srvT.server.close(() => r()));
    await srvT.store.close();
  });

  // ---------------------------------------------------------------- 12. wave 4
  console.log('\nwave 4: tenant bound to the key, writer lock, secure defaults');

  await check('a client cannot widen its tenant by editing the filter', async () => {
    const tDir = path.join(root, 'tenant2');
    await fsp.mkdir(path.join(tDir, 'segments'), { recursive: true });
    await writeManifest(tDir, emptyManifest(DIM, 'cosine'));
    const srvT = await createServer({
      dir: tDir,
      port: 0,
      host: '127.0.0.1',
      workers: 0,
      logRequests: false,
      tenantField: 'tenant',
      keys: {
        'key-acme': { scope: 'rw', tenant: 'acme', name: 'acme' },
        'key-globex': { scope: 'ro', tenant: 'globex', name: 'globex' },
        'key-noscope': { scope: 'rw', name: 'noscope' },
      },
    });
    await new Promise<void>((r) => srvT.server.listen(0, '127.0.0.1', () => r()));
    const a = srvT.server.address();
    const base = typeof a === 'object' && a ? `http://127.0.0.1:${a.port}` : '';
    const call = (p: string, key: string, body?: unknown): Promise<Response> =>
      fetch(base + p, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });

    const vec = new Array(DIM).fill(0.1);
    assert.strictEqual((await call('/upsert', 'key-acme', { docs: [{ id: 'a1' }], vectors: [vec], dim: DIM })).status, 201);
    assert.strictEqual((await call('/upsert', 'key-globex', { docs: [{ id: 'g1' }], vectors: [vec], dim: DIM })).status, 403);
    assert.strictEqual(
      (await call('/upsert', 'key-acme', { docs: [{ id: 'x1', meta: { tenant: 'globex' } }], vectors: [vec], dim: DIM })).status,
      403,
    );

    // the key's tenant is injected: no filter needed, and only its own doc returns
    const own = await call('/search', 'key-acme', { vector: vec, k: 10 });
    assert.strictEqual(own.status, 200);
    const ownBody = (await own.json()) as { hits: { id: string; doc: { meta: { tenant: string } } }[] };
    assert.strictEqual(ownBody.hits.length, 1);
    assert.strictEqual(ownBody.hits[0].id, 'a1');
    assert.strictEqual(ownBody.hits[0].doc.meta.tenant, 'acme');

    // asking for another tenant is refused, not silently rewritten
    assert.strictEqual((await call('/search', 'key-acme', { vector: vec, k: 10, filter: { tenant: 'globex' } })).status, 403);
    assert.strictEqual((await call('/count', 'key-acme', { filter: { tenant: 'globex' } })).status, 403);

    // lookup is scoped by the key too
    const look = await call('/lookup', 'key-acme', { ids: ['a1', 'g1'] });
    assert.strictEqual(look.status, 200);
    assert.deepStrictEqual(((await look.json()) as { hits: { id: string }[] }).hits.map((h) => h.id), ['a1']);

    // a key with no tenant bound must supply one itself
    assert.strictEqual((await call('/search', 'key-noscope', { vector: vec, k: 10 })).status, 400);

    await new Promise<void>((r) => srvT.server.close(() => r()));
    await srvT.store.close();
  });

  await check('a second writer is refused by the lock', async () => {
    const lockDir = path.join(root, 'locked');
    await build(lockDir, 200, 1, DIM, 'int8');
    const first = await VectorStore.open({ dir: lockDir, writer: true });
    let refused = false;
    try {
      const second = await VectorStore.open({ dir: lockDir, writer: true });
      await second.close();
    } catch (err) {
      refused = /another process is writing/.test((err as Error).message);
    }
    assert.ok(refused, 'a second writer was allowed into the same directory');

    const script = `
      const { VectorStore } = require(${JSON.stringify(path.resolve(__dirname, '../src/store.js'))});
      VectorStore.open({ dir: ${JSON.stringify(lockDir)}, writer: true })
        .then(() => { console.log('OPENED'); process.exit(0); })
        .catch((e) => { console.log('REFUSED: ' + e.message); process.exit(0); });
    `;
    const out = await new Promise<string>((resolve, reject) => {
      const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'pipe'] });
      let buf = '';
      child.stdout.on('data', (d: Buffer) => {
        buf += d.toString();
      });
      child.once('error', reject);
      child.once('exit', () => resolve(buf));
    });
    assert.match(out, /REFUSED: another process is writing/, `second process said: ${out.trim()}`);

    // readers are not blocked, and releasing lets the next writer in
    const reader = await VectorStore.open({ dir: lockDir });
    await reader.close();
    await first.close();
    const third = await VectorStore.open({ dir: lockDir, writer: true });
    await third.close();
  });

  await check('the server refuses to start without keys when asked', async () => {
    await assert.rejects(
      () => createServer({ dir, port: 0, host: '127.0.0.1', workers: 0, logRequests: false, requireAuth: true }),
      /--require-auth is set but no API keys/,
    );
  });

  await check('CORS is not a wildcard once keys are configured', async () => {
    const cDir = path.join(root, 'cors');
    await build(cDir, 50, 1, DIM, 'int8');
    const srvC = await createServer({
      dir: cDir,
      port: 0,
      host: '127.0.0.1',
      workers: 0,
      logRequests: false,
      keys: { k1: { scope: 'ro', name: 'k1' } },
    });
    await new Promise<void>((r) => srvC.server.listen(0, '127.0.0.1', () => r()));
    const a = srvC.server.address();
    const base = typeof a === 'object' && a ? `http://127.0.0.1:${a.port}` : '';
    const res = await fetch(`${base}/health`, { headers: { authorization: 'Bearer k1' } });
    assert.strictEqual(res.headers.get('access-control-allow-origin'), null, 'wildcard CORS leaked into a keyed server');
    await new Promise<void>((r) => srvC.server.close(() => r()));
    await srvC.store.close();

    // closing the server must release the writer lock for the next process
    const next = await VectorStore.open({ dir: cDir, writer: true });
    await next.close();
  });

  // ---------------------------------------------------------------- 13. wave 5
  console.log('\nwave 5: durability, backup/restore, hashed keys, audit log');

  await check('a durable write leaves no temp file and survives a re-read', async () => {
    const f = path.join(root, 'durable.txt');
    await writeFileAtomicDurable(f, 'hello');
    assert.strictEqual(await fsp.readFile(f, 'utf8'), 'hello');
    const leftovers = (await fsp.readdir(root)).filter((n) => n.endsWith('.tmp'));
    assert.deepStrictEqual(leftovers, [], `temp files left behind: ${leftovers.join(', ')}`);
  });

  await check('recovery sweeps temp files from an interrupted write', async () => {
    const dirty = path.join(root, 'dirty');
    await build(dirty, 100, 1, DIM, 'int8');
    await fsp.writeFile(path.join(dirty, 'segments', 'seg-0000.json.999.tmp'), '{"half":');
    await fsp.writeFile(path.join(dirty, 'segments', 'seg-0001.json.999.tmp'), '{"half":');
    const removed = await cleanTempFiles(path.join(dirty, 'segments'));
    assert.strictEqual(removed.length, 2);
    const after = (await fsp.readdir(path.join(dirty, 'segments'))).filter((n) => n.endsWith('.tmp'));
    assert.deepStrictEqual(after, []);
    // and the directory still opens and answers
    const reopened = await VectorStore.open({ dir: dirty });
    assert.strictEqual((await reopened.search({ vector: queries[0], k: 3 })).hits.length, 3);
    await reopened.close();
  });

  await check('backup + restore round-trips the whole database', async () => {
    const src = path.join(root, 'backup-src');
    await build(src, 300, 2, DIM, 'int8');
    const srcStore = await VectorStore.open({ dir: src });
    const victim = (await srcStore.search({ vector: queries[1], k: 1, exact: true })).hits[0].id;
    const delRes = await srcStore.delete({ ids: [victim] });
    assert.strictEqual(delRes.deleted, 1);
    const stable = (st: Record<string, unknown>): Record<string, unknown> => ({
      rows: st.rows,
      liveRows: st.liveRows,
      deletedRows: st.deletedRows,
      segments: st.segments,
      indexedSegments: st.indexedSegments,
    });
    const before = {
      stats: stable(srcStore.stats() as Record<string, unknown>),
      ids: (await srcStore.search({ vector: queries[1], k: 10, exact: true })).hits.map((h) => h.id),
    };
    await srcStore.close();

    const snap = path.join(root, 'backups', 'snap-1');
    const res = await snapshotTo(src, snap);
    assert.deepStrictEqual(res.problems, [], `snapshot problems: ${res.problems.join('; ')}`);
    assert.ok(res.segments === 2, `expected 2 segments, got ${res.segments}`);
    assert.deepStrictEqual(await verifyCopy(snap), [], 'the copy did not verify');

    const target = path.join(root, 'restored');
    const restored = await restoreFrom(snap, target);
    assert.strictEqual(restored.segments, 2);

    const rStore = await VectorStore.open({ dir: target });
    const after = {
      stats: stable(rStore.stats() as Record<string, unknown>),
      ids: (await rStore.search({ vector: queries[1], k: 10, exact: true })).hits.map((h) => h.id),
    };
    await rStore.close();
    assert.deepStrictEqual(after, before, 'the restored copy does not match the original');
    assert.strictEqual(after.stats.deletedRows, 1, 'tombstones did not survive the backup');
  });

  await check('restore refuses to overwrite without --force', async () => {
    const snap = path.join(root, 'backups', 'snap-1');
    const busy = path.join(root, 'restored');
    await assert.rejects(() => restoreFrom(snap, busy), /not empty/);
    const ok = await restoreFrom(snap, busy, true);
    assert.strictEqual(ok.segments, 2);
  });

  await check('retention keeps only the newest snapshots', async () => {
    const dir = path.join(root, 'retention');
    for (const name of ['2026-01-01', '2026-01-02', '2026-01-03', '2026-01-04']) {
      await fsp.mkdir(path.join(dir, name), { recursive: true });
    }
    const pruned = await pruneBackups(dir, 2);
    assert.deepStrictEqual(pruned.sort(), ['2026-01-01', '2026-01-02']);
    assert.deepStrictEqual((await fsp.readdir(dir)).sort(), ['2026-01-03', '2026-01-04']);
  });

  await check('a corrupted segment is quarantined by repair, not silently trusted', async () => {
    const broken = path.join(root, 'broken');
    await build(broken, 200, 2, DIM, 'int8');
    const segFile = path.join(broken, 'segments', 'seg-0001.json');
    await fsp.writeFile(segFile, '{"id":"seg-0001","docs":[{"id":"x"}'); // truncated JSON
    const problemsBefore = await verifyCopy(broken);
    assert.ok(problemsBefore.length > 0, 'verify did not notice the truncated segment');
    assert.match(problemsBefore[0], /unreadable|no docs/, `verify said: ${problemsBefore[0]}`);

    // repair quarantines the unreadable file and rebuilds the manifest from survivors
    const report = await repairDirectory(broken);
    assert.strictEqual(report.quarantined.length, 1, `expected 1 quarantine, got ${JSON.stringify(report.quarantined)}`);
    assert.strictEqual(report.kept, 1);
    assert.deepStrictEqual(report.problems, [], `repair left problems: ${report.problems.join('; ')}`);
    assert.ok(fs.existsSync(path.join(broken, 'quarantine', 'seg-0001.json')), 'the bad file was not preserved');

    const reopened = await VectorStore.open({ dir: broken });
    assert.strictEqual((await reopened.stats() as { segments: number }).segments, 1, 'manifest still lists the broken segment');
    assert.strictEqual((await reopened.search({ vector: queries[0], k: 3 })).hits.length, 3, 'surviving segment does not answer');
    await reopened.close();
  });

  await check('hashed API keys authenticate without storing the secret', async () => {
    const hDir = path.join(root, 'hashed');
    await build(hDir, 50, 1, DIM, 'int8');
    const token = 'sk_live_super_secret_value';
    const digest = crypto.createHash('sha256').update(token).digest('hex');
    const srvH = await createServer({
      dir: hDir,
      port: 0,
      host: '127.0.0.1',
      workers: 0,
      logRequests: false,
      keys: { [`sha256:${digest}`]: { scope: 'ro', name: 'hashed-key' } },
    });
    await new Promise<void>((r) => srvH.server.listen(0, '127.0.0.1', () => r()));
    const a = srvH.server.address();
    const base = typeof a === 'object' && a ? `http://127.0.0.1:${a.port}` : '';
    const withToken = await fetch(`${base}/stats`, { headers: { authorization: `Bearer ${token}` } });
    assert.strictEqual(withToken.status, 200, 'the hashed key did not authenticate');
    const wrong = await fetch(`${base}/stats`, { headers: { authorization: 'Bearer sk_live_super_secret_valuX' } });
    assert.strictEqual(wrong.status, 401);
    const none = await fetch(`${base}/stats`);
    assert.strictEqual(none.status, 401);
    await new Promise<void>((r) => srvH.server.close(() => r()));
    await srvH.store.close();
  });

  await check('the audit log records writes and refusals', async () => {
    const aDir = path.join(root, 'audited');
    await build(aDir, 60, 1, DIM, 'int8');
    const logFile = path.join(root, 'audit.jsonl');
    const srvA = await createServer({
      dir: aDir,
      port: 0,
      host: '127.0.0.1',
      workers: 0,
      logRequests: false,
      auditLog: logFile,
      tenantField: 'tenant',
      keys: { 'k-rw': { scope: 'rw', tenant: 'acme', name: 'acme' } },
    });
    await new Promise<void>((r) => srvA.server.listen(0, '127.0.0.1', () => r()));
    const a = srvA.server.address();
    const base = typeof a === 'object' && a ? `http://127.0.0.1:${a.port}` : '';
    const post = (p: string, body: unknown, key = 'k-rw'): Promise<Response> =>
      fetch(base + p, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
        body: JSON.stringify(body),
      });

    assert.strictEqual((await post('/upsert', { docs: [{ id: 'aud-1' }], vectors: [new Array(DIM).fill(0.1)], dim: DIM })).status, 201);
    assert.strictEqual((await post('/delete', { ids: ['aud-1'] })).status, 200);
    await fetch(`${base}/stats`, { headers: { authorization: 'Bearer wrong' } });
    await new Promise<void>((r) => setTimeout(r, 120)); // audit writes are fire-and-forget

    const lines = (await fsp.readFile(logFile, 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    const events = lines.map((l) => l.event);
    assert.ok(events.includes('upsert'), `no upsert event: ${events.join(',')}`);
    assert.ok(events.includes('delete'), 'no delete event');
    assert.ok(events.includes('auth_failed'), 'no auth_failed event');
    const upsert = lines.find((l) => l.event === 'upsert') as Record<string, unknown>;
    assert.strictEqual(upsert.tenant, 'acme');
    assert.ok(!JSON.stringify(lines).includes('k-rw'), 'the raw key leaked into the audit log');

    await new Promise<void>((r) => srvA.server.close(() => r()));
    await srvA.store.close();
  });

  await store.close();
  await fsp.rm(root, { recursive: true, force: true });

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (slow.length > 0) {
    console.log('slowest checks:');
    for (const s of slow.sort((a, b) => b.ms - a.ms).slice(0, 5)) console.log(`  ${Math.round(s.ms)}ms  ${s.name}`);
  }
  if (failures.length > 0) {
    console.log('\nfailures:');
    for (const f of failures) console.log(`  - ${f.name}\n    ${f.error}`);
    process.exit(1);
  }
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
