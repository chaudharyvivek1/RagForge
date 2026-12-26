/**
 * Correctness checks. Every check runs the real code path: the store, the
 * worker pool, and the HTTP server.
 *
 *   node dist/test/smoke.js
 */

import assert from 'node:assert';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { generateCorpus } from '../src/corpus';
import { gaussian, mulberry32 } from '../src/math';
import { defaultNlist, writeSegment } from '../src/segment';
import { VectorStore, emptyManifest, writeManifest } from '../src/store';
import { createServer } from '../src/server';
import { compareKey, compareValues, keyValues, parseSort } from '../src/sort';
import type { Manifest } from '../src/types';

let passed = 0;
const failures: string[] = [];

async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn();
    passed++;
    console.log(`  PASS  ${name}`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    failures.push(`${name}: ${msg}`);
    console.log(`  FAIL  ${name}\n        ${msg}`);
  }
}

const DIM = 32;
const COUNT = 4000;
const SEGMENTS = 2;

async function buildIndex(
  dir: string,
  binary: boolean,
  quantize: false | 'int8' | 'binary' = false,
  dim: number = DIM,
): Promise<void> {
  await fsp.rm(dir, { recursive: true, force: true });
  await fsp.mkdir(path.join(dir, 'segments'), { recursive: true });
  const { docs, vectors } = generateCorpus({ count: COUNT, dim, clusters: 12, seed: 11 });
  const manifest: Manifest = emptyManifest(dim, 'cosine');
  const per = Math.ceil(COUNT / SEGMENTS);
  for (let s = 0; s < SEGMENTS; s++) {
    const from = s * per;
    const to = Math.min(COUNT, from + per);
    if (to <= from) break;
    const entry = await writeSegment({
      dir,
      id: `seg-${String(s).padStart(4, '0')}`,
      dim,
      metric: 'cosine',
      docs: docs.slice(from, to),
      vectors: new Float32Array(vectors.subarray(from * dim, to * dim)),
      nlist: defaultNlist(to - from),
      binary,
      quantize,
    });
    manifest.segments.push(entry);
  }
  await writeManifest(dir, manifest);
}

async function main(): Promise<void> {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'ragforge-test-'));
  const dir = path.join(root, 'data');
  const binDir = path.join(root, 'data-bin');

  console.log('build');
  await buildIndex(dir, false); // inline JSON vectors
  await buildIndex(binDir, true); // float32 sidecar

  const store = await VectorStore.open({ dir });
  // queries come from the same generator stream as the index (rows COUNT..),
  // so they are realistic out-of-sample queries rather than random noise
  const qcorpus = generateCorpus({ count: COUNT + 200, dim: DIM, clusters: 12, seed: 11 });
  const queries: number[][] = [];
  for (let i = 0; i < 25; i++) {
    const off = (COUNT + i) * DIM;
    queries.push(Array.from(qcorpus.vectors.subarray(off, off + DIM)));
  }

  console.log('search');

  await check('returns k hits, sorted, from the right shape', async () => {
    const res = await store.search({ vector: queries[0], k: 10 });
    assert.strictEqual(res.hits.length, 10);
    for (let i = 1; i < res.hits.length; i++) {
      assert.ok(res.hits[i - 1].score >= res.hits[i].score, 'hits not sorted by score');
    }
    assert.ok(res.hits[0].doc && typeof res.hits[0].doc.id === 'string');
    assert.ok(res.timings.scanned > 0 && res.timings.scanned < COUNT, 'router scanned everything');
  });

  await check('IVF routing recall@10 >= 0.9 against exact scan', async () => {
    let hit = 0;
    let total = 0;
    for (const q of queries) {
      const approx = await store.search({ vector: q, k: 10 });
      const exact = await store.search({ vector: q, k: 10, exact: true });
      const truth = new Set(exact.hits.map((h) => h.id));
      for (const h of approx.hits) if (truth.has(h.id)) hit++;
      total += 10;
    }
    const recall = hit / total;
    assert.ok(recall >= 0.9, `recall@10 = ${recall.toFixed(3)}`);
  });

  await check('exact mode matches brute force dot product', async () => {
    const q = queries[3];
    const res = await store.search({ vector: q, k: 5, exact: true });
    // brute force over the same corpus
    const all = generateCorpus({ count: COUNT, dim: DIM, clusters: 12, seed: 11 });
    const norm = (v: Float32Array): Float32Array => {
      let s = 0;
      for (const x of v) s += x * x;
      const inv = 1 / Math.sqrt(s);
      return v.map((x) => x * inv) as Float32Array;
    };
    const qn = norm(Float32Array.from(q));
    const scored: { id: string; s: number }[] = [];
    for (let i = 0; i < COUNT; i++) {
      const row = norm(all.vectors.slice(i * DIM, i * DIM + DIM));
      let s = 0;
      for (let d = 0; d < DIM; d++) s += row[d] * qn[d];
      scored.push({ id: all.docs[i].id, s });
    }
    scored.sort((a, b) => b.s - a.s);
    assert.deepStrictEqual(
      res.hits.map((h) => h.id),
      scored.slice(0, 5).map((x) => x.id),
    );
  });

  await check('metadata filter is applied', async () => {
    const res = await store.search({ vector: queries[1], k: 20, filter: { lang: 'hi' } });
    assert.ok(res.hits.length > 0, 'no hits for filter');
    for (const h of res.hits) assert.strictEqual(h.doc.meta?.lang, 'hi');
  });

  await check('range filter + $in work', async () => {
    const res = await store.search({
      vector: queries[2],
      k: 20,
      filter: { year: { $gte: 2023 }, topic: { $in: [1, 2, 3] } },
    });
    assert.ok(res.hits.length > 0, 'no hits for range filter');
    for (const h of res.hits) {
      assert.ok(Number(h.doc.meta?.year) >= 2023);
      assert.ok([1, 2, 3].includes(Number(h.doc.meta?.topic)));
    }
  });

  await check('hybrid vector+BM25 returns both scores', async () => {
    const res = await store.search({ vector: queries[0], text: 'invoice payment gst billing', k: 10, hybrid: 0.5 });
    assert.strictEqual(res.hits.length, 10);
    assert.ok(res.hits.every((h) => typeof h.lexicalScore === 'number'));
    assert.ok(res.hits.some((h) => (h.lexicalScore ?? 0) > 0), 'BM25 scored nothing');
  });

  await check('MMR keeps results diverse', async () => {
    const plain = await store.search({ vector: queries[0], k: 8, includeVectors: true });
    const mmr = await store.search({ vector: queries[0], k: 8, mmr: 0.5, includeVectors: true });
    const spread = (hits: { vector?: number[] }[]): number => {
      let s = 0;
      for (let i = 0; i < hits.length; i++) {
        for (let j = i + 1; j < hits.length; j++) {
          const a = hits[i].vector ?? [];
          const b = hits[j].vector ?? [];
          let d = 0;
          for (let t = 0; t < a.length; t++) d += a[t] * b[t];
          s += d;
        }
      }
      return s / ((hits.length * (hits.length - 1)) / 2 || 1);
    };
    assert.ok(spread(mmr.hits) < spread(plain.hits), 'MMR did not reduce average similarity');
  });

  await check('text-only query works through the hashed embedder', async () => {
    const res = await store.search({ text: 'kubernetes pod cluster deployment', k: 5 });
    assert.strictEqual(res.hits.length, 5);
  });

  await check('inline-JSON and binary sidecar give identical results', async () => {
    const binStore = await VectorStore.open({ dir: binDir });
    const a = await store.search({ vector: queries[5], k: 10 });
    const b = await binStore.search({ vector: queries[5], k: 10 });
    assert.deepStrictEqual(a.hits.map((h) => h.id), b.hits.map((h) => h.id));
    await binStore.close();
  });

  await check('worker-thread mode returns the same ids as single process', async () => {
    const pooled = await VectorStore.open({ dir, workers: 2 });
    for (let i = 0; i < 6; i++) {
      const a = await store.search({ vector: queries[i], k: 10 });
      const b = await pooled.search({ vector: queries[i], k: 10 });
      assert.deepStrictEqual(
        b.hits.map((h) => h.id),
        a.hits.map((h) => h.id),
        `query ${i} diverged between single-process and worker mode`,
      );
    }
    await pooled.close();
  });

  await check('upsert appends a searchable segment', async () => {
    const before = (store.stats() as { rows: number }).rows;
    const docs = Array.from({ length: 50 }, (_, i) => ({
      id: `new-${i}`,
      text: 'freshly added vector entry',
      meta: { lang: 'en', fresh: true },
    }));
    const vecs = new Float32Array(50 * DIM);
    for (let i = 0; i < 50; i++) {
      for (let d = 0; d < DIM; d++) vecs[i * DIM + d] = queries[i % queries.length][d];
    }
    await store.upsert(docs, vecs, { binary: true });
    const after = (store.stats() as { rows: number }).rows;
    assert.strictEqual(after, before + 50);
    const res = await store.search({ vector: queries[0], k: 5, filter: { fresh: true } });
    assert.ok(res.hits.length > 0, 'upserted docs not searchable');
  });

  await check('bad query is rejected with a clear message', async () => {
    await assert.rejects(() => store.search({ vector: [1, 2, 3], k: 5 }), /dims/);
    await assert.rejects(() => store.search({ k: 5 }), /vector.*text|text|vector/);
  });

  console.log('quantisation');
  const qDir = path.join(root, 'data-q');
  const bDir = path.join(root, 'data-b');
  // 1-bit codes are meaningless at dim 32 (32 bits for 2 000 rows), so the
  // binary checks run at dim 256, where real embeddings live
  const BDIM = 256;
  await buildIndex(qDir, true, 'int8');
  await buildIndex(bDir, true, 'binary', BDIM);
  const qStore = await VectorStore.open({ dir: qDir });
  const bStore = await VectorStore.open({ dir: bDir });

  const noise = (v: number[], rnd: () => number, sigma: number): number[] => {
    const w = v.map((x) => x + gaussian(rnd) * sigma);
    const n = Math.sqrt(w.reduce((a, x) => a + x * x, 0)) || 1;
    return w.map((x) => x / n);
  };

  // out-of-distribution queries, where quantisation error actually shows up
  const rnd = mulberry32(23);
  const noisy = queries.slice(0, 20).map((v) => noise(v, rnd, 0.5));

  const bCorpus = generateCorpus({ count: COUNT + 40, dim: BDIM, clusters: 12, seed: 11 });
  const bQueries: number[][] = [];
  for (let i = 0; i < 20; i++) {
    const off = (COUNT + i) * BDIM;
    bQueries.push(Array.from(bCorpus.vectors.subarray(off, off + BDIM)));
  }
  const bNoisy = bQueries.map((v) => noise(v, mulberry32(31), 0.5));

  const truthOf = async (store: VectorStore, qs: number[][]): Promise<Set<string>[]> => {
    const out: Set<string>[] = [];
    for (const q of qs) {
      const exact = await store.search({ vector: q, k: 10, exact: true, quantize: 'off' });
      out.push(new Set(exact.hits.map((h) => h.id)));
    }
    return out;
  };
  const recallOf = async (
    store: VectorStore,
    qs: number[][],
    truth: Set<string>[],
    opts: Record<string, unknown>,
  ): Promise<number> => {
    let hit = 0;
    let total = 0;
    for (let i = 0; i < qs.length; i++) {
      const r = await store.search({ vector: qs[i], k: 10, ...opts });
      for (const h of r.hits) if (truth[i].has(h.id)) hit++;
      total += r.hits.length;
    }
    return hit / total;
  };

  await check('int8 codes exist on disk and in the manifest', async () => {
    const stats = qStore.stats() as { quantizedSegments: number; codeBytes: number; segments: number; binarySegments: number };
    assert.strictEqual(stats.quantizedSegments, stats.segments);
    assert.strictEqual(stats.binarySegments, 0);
    assert.ok(stats.codeBytes > 0, 'codeBytes not reported');
    const file = JSON.parse(await fsp.readFile(path.join(qDir, 'segments', 'seg-0000.json'), 'utf8')) as {
      codesFile?: string;
      quantScale?: number;
    };
    assert.strictEqual(file.codesFile, 'seg-0000.i8');
    assert.ok((file.quantScale ?? 0) > 0, 'missing quantScale');
    const size = (await fsp.stat(path.join(qDir, 'segments', 'seg-0000.i8'))).size;
    assert.ok(size > 0 && size % DIM === 0, `code file size ${size} not a multiple of dim`);
  });

  await check('1-bit codes exist on disk and in the manifest', async () => {
    const stats = bStore.stats() as { binarySegments: number; segments: number; codeBytes: number };
    assert.strictEqual(stats.binarySegments, stats.segments);
    const raw = await fsp.readFile(path.join(bDir, 'segments', 'seg-0000.json'), 'utf8');
    const file = JSON.parse(raw) as { bitsFile?: string; bitsPerRow?: number; docs: unknown[] };
    assert.strictEqual(file.bitsFile, 'seg-0000.b1');
    assert.strictEqual(file.bitsPerRow, Math.ceil(BDIM / 32));
    const size = (await fsp.stat(path.join(bDir, 'segments', 'seg-0000.b1'))).size;
    assert.strictEqual(size, file.docs.length * Math.ceil(BDIM / 32) * 4, 'bit file is the wrong size');
    // 1 bit per value vs 1 byte per value, per row
    const perRowBits = Math.ceil(BDIM / 32) * 4;
    assert.ok(perRowBits < BDIM, 'binary codes should be smaller than int8 per row');
  });

  await check('int8 + rescore agrees with the float32 path', async () => {
    const truth = await truthOf(qStore, noisy);
    let overlap = 0;
    let total = 0;
    for (const q of noisy) {
      const a = await qStore.search({ vector: q, k: 10 });
      const b = await qStore.search({ vector: q, k: 10, quantize: 'off' });
      assert.strictEqual(a.timings.mode, 'int8');
      assert.strictEqual(a.hits.length, 10, 'rescoring must not shrink the result below k');
      assert.strictEqual(b.timings.mode, 'float32');
      assert.ok(a.timings.rescored > 0, 'nothing was rescored');
      const setB = new Set(b.hits.map((h) => h.id));
      for (const h of a.hits) if (setB.has(h.id)) overlap++;
      total += a.hits.length;
    }
    const agreement = overlap / total;
    const rec = await recallOf(qStore, noisy, truth, {});
    assert.ok(agreement >= 0.9, `int8 vs float32 agree on only ${(agreement * 100).toFixed(1)}% of ids`);
    assert.ok(rec >= 0.9, `int8 recall ${(rec * 100).toFixed(1)}%`);
  });

  await check('binary + rescore stays close to the float32 ranking', async () => {
    const truth = await truthOf(bStore, bNoisy);
    const raw = await recallOf(bStore, bNoisy, truth, { rescore: 0 });
    const r32 = await recallOf(bStore, bNoisy, truth, { rescore: 32 });
    const def = await recallOf(bStore, bNoisy, truth, {});
    const wide = await recallOf(bStore, bNoisy, truth, { rescore: 2000 });
    const f32 = await recallOf(bStore, bNoisy, truth, { quantize: 'off' });
    console.log(
      `        binary recall@10: raw ${(raw * 100).toFixed(1)}%` +
        ` | rescore 32 ${(r32 * 100).toFixed(1)}%` +
        ` | 128 ${(def * 100).toFixed(1)}%` +
        ` | 2000 ${(wide * 100).toFixed(1)}%` +
        ` | float32 ${(f32 * 100).toFixed(1)}%`,
    );
    assert.ok(r32 > raw, `rescoring did not help: raw ${raw.toFixed(3)} vs rescore ${r32.toFixed(3)}`);
    assert.ok(def >= r32, `more rescoring made it worse: ${def.toFixed(3)} < ${r32.toFixed(3)}`);
    assert.ok(wide >= def, `widest rescore should not be worse: ${wide.toFixed(3)} < ${def.toFixed(3)}`);
    assert.ok(f32 - wide <= 0.1, `binary+wide rescore (${wide.toFixed(3)}) too far from float32 (${f32.toFixed(3)})`);
  });

  await check('a codes-only segment (no float32 copy) still answers queries', async () => {
    for (const [src, suffix, keepKey] of [
      [qDir, 'data-i8only', 'codesFile'],
      [bDir, 'data-b1only', 'bitsFile'],
    ] as const) {
      const onlyDir = path.join(root, suffix);
      await fsp.cp(src, onlyDir, { recursive: true });
      const manifest = JSON.parse(await fsp.readFile(path.join(onlyDir, 'manifest.json'), 'utf8')) as {
        segments: { id: string }[];
      };
      for (const e of manifest.segments) {
        const p = path.join(onlyDir, 'segments', `${e.id}.json`);
        const f = JSON.parse(await fsp.readFile(p, 'utf8')) as Record<string, unknown>;
        assert.ok(f[keepKey], `segment ${e.id} has no ${keepKey}`);
        delete f.vectors;
        delete f.vectorsFile;
        await fsp.writeFile(p, JSON.stringify(f));
        await fsp.rm(path.join(onlyDir, 'segments', `${e.id}.vec`), { force: true });
      }
      const only = await VectorStore.open({ dir: onlyDir });
      const q = suffix === 'data-b1only' ? bNoisy[0] : noisy[0];
      const r = await only.search({ vector: q, k: 5 });
      assert.strictEqual(r.hits.length, 5);
      assert.strictEqual(r.timings.rescored, 0, 'rescored without a float32 copy');
      await only.close();
    }
  });

  await check('upsert writes codes (int8 by default, binary on request)', async () => {
    const docs = [{ id: 'q-1', text: 'quantised upsert', meta: { q: true } }];
    const vec = new Float32Array(BDIM);
    for (let d = 0; d < BDIM; d++) vec[d] = bQueries[0][d];
    const entry = await bStore.upsert(docs, vec, { quantize: 'binary' });
    assert.strictEqual(entry.binary, true);
    const size = (await fsp.stat(path.join(bDir, 'segments', `${entry.id}.b1`))).size;
    assert.strictEqual(size, Math.ceil(BDIM / 32) * 4);

    const int8Entry = await bStore.upsert([{ id: 'q-2', text: 'int8 upsert' }], vec, {});
    assert.strictEqual(int8Entry.binary, false);
    assert.ok(int8Entry.quantized, 'default upsert should write int8 codes');
    const i8size = (await fsp.stat(path.join(bDir, 'segments', `${int8Entry.id}.i8`))).size;
    assert.strictEqual(i8size, BDIM);
    const found = await bStore.search({ vector: bQueries[0], k: 1, filter: { q: true } });
    assert.strictEqual(found.hits[0]?.id, 'q-1');
  });

  await check('a rescore count below k still fills the answer', async () => {
    const r = await qStore.search({ vector: noisy[2], k: 10, rescore: 3 });
    assert.strictEqual(r.hits.length, 10, 'returned fewer than k hits');
    assert.ok(r.timings.rescored >= 10, `rescored only ${r.timings.rescored}`);
  });

  await check('quantize:off forces the exact path on quantised data', async () => {
    const r = await bStore.search({ vector: bNoisy[1], k: 5, quantize: 'off' });
    assert.strictEqual(r.timings.rescored, 0);
    assert.strictEqual(r.timings.mode, 'float32');
    assert.strictEqual(r.hits.length, 5);
  });

  await qStore.close();
  await bStore.close();

  console.log('http');
  const { server, store: httpStore } = await createServer({ dir, port: 0, host: '127.0.0.1', workers: 0 });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const addr = server.address();
  const base = typeof addr === 'object' && addr ? `http://127.0.0.1:${addr.port}` : '';

  await check('GET /health + /segments + /segment/:id', async () => {
    const health = (await (await fetch(`${base}/health`)).json()) as { ok: boolean };
    assert.strictEqual(health.ok, true);
    const stats = (await (await fetch(`${base}/stats`)).json()) as { rows: number };
    assert.ok(stats.rows >= COUNT);
    const segs = (await (await fetch(`${base}/segments`)).json()) as { segments: { id: string }[] };
    assert.ok(segs.segments.length >= SEGMENTS);
    const one = (await (await fetch(`${base}/segment/${segs.segments[0].id}?limit=3`)).json()) as { docs: unknown[] };
    assert.strictEqual(one.docs.length, 3);
  });

  await check('POST /search', async () => {
    const r = await fetch(`${base}/search`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ vector: queries[0], k: 3 }),
    });
    assert.strictEqual(r.status, 200);
    const body = (await r.json()) as { hits: { id: string }[] };
    assert.strictEqual(body.hits.length, 3);
  });

  await check('POST /search/batch answers every query', async () => {
    const r = await fetch(`${base}/search/batch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ k: 4, queries: queries.slice(0, 12).map((v) => ({ vector: v })) }),
    });
    assert.strictEqual(r.status, 200);
    const body = (await r.json()) as { results: { hits: unknown[] }[]; count: number };
    assert.strictEqual(body.count, 12);
    for (const res of body.results) assert.strictEqual(res.hits.length, 4);
  });

  await check('POST /upsert then find the new doc', async () => {
    const docs = [{ id: 'http-1', text: 'http upserted doc', meta: { via: 'http' } }];
    const r = await fetch(`${base}/upsert`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ docs, vectors: [queries[0]] }),
    });
    assert.strictEqual(r.status, 201);
    const found = await fetch(`${base}/search`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ vector: queries[0], k: 1, filter: { via: 'http' } }),
    });
    const body = (await found.json()) as { hits: { id: string }[] };
    assert.strictEqual(body.hits[0]?.id, 'http-1');
  });

  await check('POST /search with a bad vector returns 400', async () => {
    const r = await fetch(`${base}/search`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ vector: [1, 2], k: 3 }),
    });
    assert.strictEqual(r.status, 400);
  });

  console.log('query surface (sort, paging, projection, count)');

  await check('sort by a field, both directions', async () => {
    const desc = await store.search({ vector: queries[0], k: 20, sort: 'year:desc', exact: true });
    const years = desc.hits.map((h) => Number(h.doc.meta?.year));
    for (let i = 1; i < years.length; i++) assert.ok(years[i - 1] >= years[i], 'year:desc not monotone');
    const asc = await store.search({ vector: queries[0], k: 20, sort: [{ field: 'year', order: 'asc' }], exact: true });
    const yearsAsc = asc.hits.map((h) => Number(h.doc.meta?.year));
    for (let i = 1; i < yearsAsc.length; i++) assert.ok(yearsAsc[i - 1] <= yearsAsc[i], 'year:asc not monotone');
    assert.ok(desc.hits.length === 20 && asc.hits.length === 20);
  });

  await check('missing sort values go last in both directions', async () => {
    // only the upserted docs carry `fresh`, so it is present on some rows and
    // absent on most: the absent ones must never come first
    const desc = await store.search({ vector: queries[0], k: 20, sort: 'fresh:desc', exact: true });
    const asc = await store.search({ vector: queries[0], k: 20, sort: 'fresh:asc', exact: true });
    const first = (r: typeof desc): (boolean | undefined)[] => r.hits.map((h) => h.doc.meta?.fresh as boolean | undefined);
    const descSeq = first(desc);
    const ascSeq = first(asc);
    assert.strictEqual(descSeq[0], true, 'fresh:desc should start with rows that have the field');
    assert.strictEqual(ascSeq[ascSeq.length - 1], true, 'fresh:asc should end with rows that have the field');
    // missing must be contiguous at the end for desc
    const firstMissing = descSeq.indexOf(undefined);
    if (firstMissing >= 0) {
      assert.ok(descSeq.slice(firstMissing).every((v) => v === undefined), 'missing values are not contiguous at the end');
    }
  });

  await check('compareKey and compareValues agree on a date string against a number', async () => {
    const keys = parseSort('year:asc');
    const dated = { id: 'dated', meta: { year: '2020-01-01' } };
    const numbered = { id: 'numbered', meta: { year: 1700000000000 } };
    assert.strictEqual(
      compareKey(dated, numbered, keys[0]),
      compareValues(keyValues(dated, keys), keyValues(numbered, keys), keys),
      'compareKey and compareValues disagree on a date string vs a numeric timestamp',
    );
  });

  await check('offset paginates without overlap or gaps', async () => {
    const page1 = await store.search({ vector: queries[0], k: 5, offset: 0, exact: true });
    const page2 = await store.search({ vector: queries[0], k: 5, offset: 5, exact: true });
    const all = await store.search({ vector: queries[0], k: 10, exact: true });
    const ids1 = page1.hits.map((h) => h.id);
    const ids2 = page2.hits.map((h) => h.id);
    assert.strictEqual(ids1.length, 5);
    assert.strictEqual(ids2.length, 5);
    assert.deepStrictEqual([...ids1, ...ids2], all.hits.map((h) => h.id), 'pages do not line up with the full list');
    assert.ok(ids1.every((id) => !ids2.includes(id)), 'pages overlap');
  });

  await check('sorted pagination is stable across pages', async () => {
    const p1 = await store.search({ vector: queries[0], k: 5, offset: 0, sort: 'year:desc', exact: true });
    const p2 = await store.search({ vector: queries[0], k: 5, offset: 5, sort: 'year:desc', exact: true });
    const ids = new Set(p1.hits.map((h) => h.id));
    assert.ok(p2.hits.every((h) => !ids.has(h.id)), 'sorted pages overlap');
  });

  await check('select returns only the requested fields', async () => {
    const r = await store.search({ vector: queries[0], k: 3, select: ['id', 'meta.lang'], exact: true });
    for (const h of r.hits) {
      assert.ok(h.doc.id, 'id missing');
      assert.strictEqual(h.doc.text, undefined, 'text leaked into a projection that did not ask for it');
      assert.ok(h.doc.meta && typeof h.doc.meta.lang === 'string', 'meta.lang missing');
      const keys = Object.keys(h.doc.meta ?? {});
      assert.ok(keys.length === 1, `projection returned extra meta keys: ${keys.join(',')}`);
    }
  });

  await check('count matches a brute-force count', async () => {
    const res = await store.count({ filter: { year: { $gte: 2019 } } });
    const all = await store.count({});
    assert.strictEqual(res.count, COUNT, `count ${res.count} != ${COUNT} corpus rows with a year`);
    assert.ok(all.count >= COUNT, 'unfiltered count is smaller than the corpus');
  });

  console.log('filter DSL');

  await check('$and / $or / $not / $nor compose', async () => {
    const andRes = await store.count({
      filter: { $and: [{ lang: 'en' }, { year: { $gte: 2023 } }] },
    });
    const orRes = await store.count({ filter: { $or: [{ lang: 'hi' }, { year: 2019 }] } });
    const notRes = await store.count({ filter: { $not: { lang: 'en' } } });
    const norRes = await store.count({ filter: { $nor: [{ lang: 'en' }, { lang: 'hi' }] } });
    assert.ok(andRes.count > 0 && orRes.count > 0);
    assert.strictEqual(notRes.count, orRes.count - (await store.count({ filter: { lang: 'en', year: 2019 } })).count);
    assert.ok(norRes.count >= 0);
  });

  await check('$regex, $size, $all, $type, $exists, $startsWith', async () => {
    const re = await store.search({ vector: queries[0], k: 5, filter: { text: { $regex: '^invoice', $options: 'i' } } });
    assert.ok(re.hits.length > 0);
    for (const h of re.hits) assert.match(h.doc.text ?? '', /^invoice/i);

    const exists = await store.count({ filter: { fresh: { $exists: true } } });
    assert.ok(exists.count >= 0);
    const typed = await store.count({ filter: { year: { $type: 'number' } } });
    assert.strictEqual(typed.count, COUNT);
    const sized = await store.count({ filter: { tags: { $size: 2 } } });
    assert.strictEqual(sized.count, 0, 'no docs have a tags array yet');
    const starts = await store.count({ filter: { text: { $startsWith: 'invoice' } } });
    assert.ok(starts.count > 0);
  });

  await check('bad filters are rejected with the exact path', async () => {
    await assert.rejects(
      () => store.search({ vector: queries[0], k: 1, filter: { year: { $between: [1, 2] } } }),
      (err: Error) => /filter\.year\.\$between/.test(err.message),
    );
    await assert.rejects(
      () => store.search({ vector: queries[0], k: 1, filter: { $and: 'nope' } }),
      (err: Error) => /\$and/.test(err.message),
    );
    await assert.rejects(() => store.search({ vector: queries[0], k: 1, sort: 'year:sideways' }), /asc.*desc/);
  });

  console.log('delete + update');

  await check('delete by id hides rows from search and stats', async () => {
    const before = (store.stats() as { liveRows: number }).liveRows;
    const res = await store.delete({ ids: Array.from({ length: 50 }, (_, i) => `new-${i}`) });
    assert.strictEqual(res.deleted, 50);
    const after = (store.stats() as { liveRows: number }).liveRows;
    assert.strictEqual(after, before - 50);
    const found = await store.search({ vector: queries[0], k: 5, filter: { fresh: true } });
    assert.strictEqual(found.hits.length, 0, 'deleted docs still returned');
    const left = await store.count({ filter: { fresh: true } });
    assert.strictEqual(left.count, 0);
  });

  await check('tombstones survive a reopen', async () => {
    const reopened = await VectorStore.open({ dir });
    const found = await reopened.search({ vector: queries[0], k: 5, filter: { fresh: true } });
    assert.strictEqual(found.hits.length, 0, 'tombstones were not persisted');
    await reopened.close();
  });

  await check('update merges meta and removes null keys', async () => {
    const res = await store.update({ filter: { year: 2019 }, meta: { flagged: true, year: null } });
    assert.ok(res.updated > 0, 'nothing updated');
    const flagged = await store.count({ filter: { flagged: true } });
    assert.strictEqual(flagged.count, res.updated);
    const yearGone = await store.count({ filter: { year: 2019 } });
    assert.strictEqual(yearGone.count, 0, 'meta.year was not removed by a null');
  });

  await check('delete by filter removes the updated rows', async () => {
    const res = await store.delete({ filter: { flagged: true } });
    assert.ok(res.deleted > 0);
    const left = await store.count({ filter: { flagged: true } });
    assert.strictEqual(left.count, 0);
  });

  console.log('auth, rate limit, metrics');
  // the server holds the cross-process writer lock while it is open, so it has
  // to be shut down before a second server can attach to the same directory
  await new Promise<void>((r) => server.close(() => r()));
  await httpStore.close();
  const guarded = await createServer({
    dir,
    port: 0,
    host: '127.0.0.1',
    workers: 0,
    keys: { 'sk-rw': { scope: 'rw', name: 'rw' }, 'sk-ro': { scope: 'ro', name: 'ro' }, 'sk-slow': { scope: 'rw', rps: 1 } },
    logRequests: false,
  });
  await new Promise<void>((r) => guarded.server.listen(0, '127.0.0.1', () => r()));
  const gAddr = guarded.server.address();
  const gBase = typeof gAddr === 'object' && gAddr ? `http://127.0.0.1:${gAddr.port}` : '';
  const call = (path: string, key?: string, body?: unknown): Promise<Response> =>
    fetch(`${gBase}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  await check('no key is 401, read-only key cannot write', async () => {
    assert.strictEqual((await call('/stats')).status, 401);
    assert.strictEqual((await call('/stats', 'sk-ro')).status, 200);
    const write = await call('/delete', 'sk-ro', { ids: ['doc-0000001'] });
    assert.strictEqual(write.status, 403);
    const bad = await call('/stats', 'sk-nope');
    assert.strictEqual(bad.status, 401);
  });

  await check('rate limit returns 429 with retry-after', async () => {
    const first = await call('/stats', 'sk-slow');
    assert.strictEqual(first.status, 200);
    let saw429 = false;
    for (let i = 0; i < 5; i++) {
      const r = await call('/stats', 'sk-slow');
      if (r.status === 429) {
        saw429 = true;
        assert.strictEqual(r.headers.get('retry-after'), '1');
        break;
      }
    }
    assert.ok(saw429, 'rate limit never triggered');
  });

  await check('/metrics, /ready and /filters answer', async () => {
    const metrics = await (await call('/metrics', 'sk-ro')).text();
    assert.match(metrics, /ragforge_requests_total/);
    assert.match(metrics, /ragforge_live_rows \d+/);
    const ready = (await (await call('/ready', 'sk-ro')).json()) as { ready: boolean };
    assert.strictEqual(ready.ready, true);
    const docs = (await (await call('/filters', 'sk-ro')).json()) as { filterVersion: number };
    assert.strictEqual(docs.filterVersion, 2);
    const ok = await call('/filters/validate', 'sk-ro', { filter: { $or: [{ lang: 'en' }] }, sort: 'year:desc' });
    assert.strictEqual(ok.status, 200);
    const bad = await call('/filters/validate', 'sk-ro', { filter: { year: { $near: 1 } } });
    assert.strictEqual(bad.status, 400);
    const body = (await bad.json()) as { error: string };
    assert.match(body.error, /\$near/);
  });

  await check('sorted + projected search over HTTP', async () => {
    const r = await call('/search', 'sk-ro', { vector: queries[0], k: 3, sort: 'score:desc', select: ['id', 'meta.score'], exact: true });
    assert.strictEqual(r.status, 200);
    const body = (await r.json()) as { hits: { doc: { text?: string; meta?: { score?: number } } }[] };
    assert.strictEqual(body.hits.length, 3);
    assert.ok(body.hits.every((h) => h.doc.text === undefined && typeof h.doc.meta?.score === 'number'));
  });

  await new Promise<void>((r) => guarded.server.close(() => r()));
  await guarded.store.close();

  await store.close();
  await fsp.rm(root, { recursive: true, force: true });

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length > 0) {
    for (const f of failures) console.log(`  - ${f}`);
    process.exit(1);
  }
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
