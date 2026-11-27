/**
 * Benchmark matrix: every knob, measured against exact ground truth, on several
 * data shapes, at a size that actually costs something.
 *
 *   node dist/bench/matrix.js --phase sweep    --rows 200000 --dim 128 --shape clustered
 *   node dist/bench/matrix.js --phase features --rows 200000 --dim 128
 *   node dist/bench/matrix.js --phase shapes   --rows 50000  --dim 128
 *   node dist/bench/matrix.js --report
 *
 * Results accumulate in bench/results.json; `--report` turns them into
 * docs/BENCHMARKS.md. Every recall number is measured against a full float32
 * scan of the same corpus, never against another approximate run.
 */

import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { defaultNlist, writeSegment } from '../src/segment';
import { VectorStore, emptyManifest, writeManifest } from '../src/store';
import { makeVectors } from './shapes';
import type { Shape } from './shapes';
import type { Manifest } from '../src/types';

const RESULTS = path.join(__dirname, '..', '..', 'bench', 'results.json');

interface Row {
  phase: string;
  shape: string;
  rows: number;
  dim: number;
  config: Record<string, unknown>;
  metrics: Record<string, number | string>;
  at: string;
}

function flag(argv: string[], name: string, fallback: string): string {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
}

const round = (v: number, d = 2): number => Math.round(v * 10 ** d) / 10 ** d;
const mb = (b: number): string => `${(b / 1024 / 1024).toFixed(1)} MB`;

async function loadResults(): Promise<Row[]> {
  try {
    return JSON.parse(await fsp.readFile(RESULTS, 'utf8')) as Row[];
  } catch {
    return [];
  }
}

async function saveRows(rows: Row[]): Promise<void> {
  const existing = await loadResults();
  const key = (r: Row): string => `${r.phase}|${r.shape}|${r.rows}|${r.dim}|${JSON.stringify(r.config)}`;
  const map = new Map(existing.map((r) => [key(r), r]));
  for (const r of rows) map.set(key(r), r);
  const all = [...map.values()].sort((a, b) => a.phase.localeCompare(b.phase));
  await fsp.mkdir(path.dirname(RESULTS), { recursive: true });
  await fsp.writeFile(RESULTS, JSON.stringify(all, null, 1));
}

interface Built {
  dir: string;
  rows: number;
  dim: number;
  shape: Shape;
  buildMs: number;
  bytes: number;
  segments: number;
}

async function build(
  shape: Shape,
  rows: number,
  dim: number,
  segments: number,
  nlist: number,
  quantize: false | 'int8' | 'binary' = 'int8',
): Promise<Built> {
  const dir = path.join(os.tmpdir(), `ragforge-m-${shape}-${rows}-${dim}-${quantize || 'f32'}`);
  await fsp.rm(dir, { recursive: true, force: true });
  await fsp.mkdir(path.join(dir, 'segments'), { recursive: true });
  const t0 = performance.now();
  const { docs, vectors } = makeVectors(shape, rows, dim, 7);
  const manifest: Manifest = emptyManifest(dim, 'cosine');
  const per = Math.ceil(rows / segments);
  let bytes = 0;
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
      nlist: nlist || defaultNlist(to - from),
      binary: true,
      quantize,
    });
    manifest.segments.push(entry);
    bytes += entry.bytes ?? 0;
  }
  await writeManifest(dir, manifest);
  return { dir, rows, dim, shape, buildMs: performance.now() - t0, bytes, segments: manifest.segments.length };
}

/** queries from the same distribution, never used to build the index */
function queriesFor(shape: Shape, rows: number, dim: number, n = 40): number[][] {
  const { vectors } = makeVectors(shape, rows + n, dim, 7);
  const out: number[][] = [];
  for (let i = 0; i < n; i++) {
    const off = (rows + i) * dim;
    out.push(Array.from(vectors.subarray(off, off + dim)));
  }
  return out;
}

async function truth(store: VectorStore, queries: number[][], k: number): Promise<Set<string>[]> {
  const out: Set<string>[] = [];
  for (const q of queries) {
    const r = await store.search({ vector: q, k, exact: true, quantize: 'off' });
    out.push(new Set(r.hits.map((h) => h.id)));
  }
  return out;
}

async function measure(
  store: VectorStore,
  queries: number[][],
  opts: Record<string, unknown>,
  k: number,
  truthSets?: Set<string>[],
): Promise<{ p50: number; p95: number; qps: number; recall?: number; scanned: number; rescored: number; indexed: number; mode: string }> {
  // warm up
  for (let i = 0; i < 8; i++) await store.search({ vector: queries[i % queries.length], k, ...opts });
  const lat: number[] = [];
  let hit = 0;
  let total = 0;
  let scanned = 0;
  let rescored = 0;
  let indexed = 0;
  let mode = 'float32';
  for (let i = 0; i < 60; i++) {
    const q = queries[i % queries.length];
    const t = performance.now();
    const r = await store.search({ vector: q, k, ...opts });
    lat.push(performance.now() - t);
    scanned += r.timings.scanned;
    rescored += r.timings.rescored;
    indexed += r.timings.indexed ?? 0;
    mode = r.timings.mode;
    if (truthSets) {
      const idx = i % queries.length;
      const set = truthSets[idx];
      for (const h of r.hits) if (set.has(h.id)) hit++;
      total += r.hits.length;
    }
  }
  lat.sort((a, b) => a - b);
  const p50 = lat[Math.floor(lat.length / 2)];
  return {
    p50: round(p50),
    p95: round(lat[Math.floor(lat.length * 0.95)]),
    qps: round(1000 / p50, 0),
    recall: truthSets ? round((hit / Math.max(1, total)) * 100, 1) : undefined,
    scanned: Math.round(scanned / 60),
    rescored: Math.round(rescored / 60),
    indexed: Math.round(indexed / 60),
    mode,
  };
}

// ---------------------------------------------------------------- phases

async function phaseSweep(rows: number, dim: number, shape: Shape): Promise<Row[]> {
  const out: Row[] = [];
  const queries = queriesFor(shape, rows, dim, 40);

  // one dataset per code type: a segment stores either int8 or 1-bit codes
  for (const mode of [false, 'int8', 'binary'] as (false | 'int8' | 'binary')[]) {
    const built = await build(shape, rows, dim, 16, 64, mode);
    const store = await VectorStore.open({ dir: built.dir });
    const t = await truth(store, queries, 10);
    const label = mode || 'float32';

    for (const topCells of [2, 4, 8, 16, 32]) {
      const m = await measure(store, queries, { topCells, rescore: 128 }, 10, t);
      out.push({
        phase: 'sweep',
        shape,
        rows,
        dim,
        config: { quantize: label, topCells, rescore: mode ? 128 : 0 },
        metrics: m,
        at: new Date().toISOString(),
      });
      console.log(
        `  ${label.padEnd(7)} topCells=${String(topCells).padStart(2)}  ` +
          `p50=${String(m.p50).padStart(6)}ms  recall=${String(m.recall).padStart(5)}%  ` +
          `scanned=${String(m.scanned).padStart(7)}  rescored=${m.rescored}  mode=${m.mode}`,
      );
    }

    // how deep the rescore has to go, at a fixed cell budget
    if (mode) {
      for (const rescore of [0, 32, 128, 512]) {
        const m = await measure(store, queries, { topCells: 4, rescore }, 10, t);
        out.push({
          phase: 'sweep',
          shape,
          rows,
          dim,
          config: { quantize: label, topCells: 4, rescore },
          metrics: m,
          at: new Date().toISOString(),
        });
        console.log(
          `  ${label.padEnd(7)} rescore=${String(rescore).padStart(4)}  p50=${String(m.p50).padStart(6)}ms  ` +
            `recall=${String(m.recall).padStart(5)}%  rescored=${m.rescored}`,
        );
      }
    }

    await store.close();
    await fsp.rm(built.dir, { recursive: true, force: true });
  }
  return out;
}

async function phaseFeatures(rows: number, dim: number): Promise<Row[]> {
  const built = await build('clustered', rows, dim, 16, 64);
  const store = await VectorStore.open({ dir: built.dir });
  const queries = queriesFor('clustered', rows, dim, 40);
  const out: Row[] = [];
  const push = async (config: Record<string, unknown>, opts: Record<string, unknown>, k = 10): Promise<void> => {
    const m = await measure(store, queries, opts, k);
    out.push({ phase: 'features', shape: 'clustered', rows, dim, config, metrics: m, at: new Date().toISOString() });
    console.log(`  ${String(config.label).padEnd(34)} p50=${String(m.p50).padStart(6)}ms  p95=${String(m.p95).padStart(6)}ms  qps=${String(m.qps).padStart(5)}`);
  };

  await push({ label: 'search k=1' }, {}, 1);
  await push({ label: 'search k=10' }, {}, 10);
  await push({ label: 'search k=100' }, {}, 100);
  await push({ label: 'filter: equality {lang}' }, { filter: { lang: 'en' } });
  await push({ label: 'filter: range {year $gte}' }, { filter: { year: { $gte: 2022 } } });
  await push({ label: 'filter: logical $and/$or' }, { filter: { $and: [{ lang: 'en' }, { $or: [{ bucket: 1 }, { bucket: 3 }] }] } });
  await push({ label: 'filter: $regex on text' }, { filter: { text: { $regex: 'invoice' } } });
  await push({ label: 'filter + search, 1% selective' }, { filter: { year: 2019, bucket: 2, lang: 'hi' } });
  await push({ label: 'sort by payload (year:desc)' }, { sort: 'year:desc' });
  await push({ label: 'sort + filter' }, { sort: 'score:desc', filter: { lang: 'en' } });
  await push({ label: 'select projection' }, { select: ['id', 'meta.year'] });
  await push({ label: 'offset 0 page of 10' }, { offset: 0 });
  await push({ label: 'offset 500 page of 10' }, { offset: 500 });
  await push({ label: 'hybrid (vector + BM25)' }, { text: 'invoice payment gst', hybrid: 0.5 });
  await push({ label: 'mmr diversity 0.5' }, { mmr: 0.5 });
  await push({ label: 'exact full scan (ground truth)' }, { exact: true, quantize: 'off' });

  // batch: 100 queries in one call
  {
    const batch = queries.slice(0, 25).map((v) => ({ vector: v, k: 10 }));
    const t0 = performance.now();
    for (let r = 0; r < 4; r++) await store.searchMany(batch);
    const ms = performance.now() - t0;
    const per = ms / (batch.length * 4);
    out.push({
      phase: 'features',
      shape: 'clustered',
      rows,
      dim,
      config: { label: 'batch of 100 queries' },
      metrics: { p50: round(per), p95: round(per), qps: round(1000 / per, 0), scanned: 0, rescored: 0, mode: 'batch' },
      at: new Date().toISOString(),
    });
    console.log(`  ${'batch of 100 queries'.padEnd(34)} per-query ${round(per)}ms  -> ${round(1000 / per, 0)} qps`);
  }

  // count / delete / upsert throughput on a scratch copy
  {
    const t0 = performance.now();
    const c = await store.count({ filter: { lang: 'en' } });
    const ms = performance.now() - t0;
    out.push({
      phase: 'features', shape: 'clustered', rows, dim,
      config: { label: 'count {lang:en}' },
      metrics: { p50: round(ms), p95: round(ms), qps: round(1000 / ms, 0), scanned: c.count, rescored: 0, mode: 'count' },
      at: new Date().toISOString(),
    });
    console.log(`  ${'count {lang:en}'.padEnd(34)} ${round(ms)}ms  -> ${c.count} rows`);
  }

  // workers
  const pooled = await VectorStore.open({ dir: built.dir, workers: 2 });
  {
    const conc = 8;
    const run = async (s: VectorStore): Promise<number> => {
      let next = 0;
      const t0 = performance.now();
      await Promise.all(
        Array.from({ length: conc }, async () => {
          while (next < 120) {
            const i = next++;
            await s.search({ vector: queries[i % queries.length], k: 10 });
          }
        }),
      );
      return (120 / (performance.now() - t0)) * 1000;
    };
    const single = await run(store);
    const multi = await run(pooled);
    out.push({
      phase: 'features', shape: 'clustered', rows, dim,
      config: { label: 'concurrent qps, 1 process' },
      metrics: { p50: round(1000 / single, 2), p95: 0, qps: round(single, 0), scanned: 0, rescored: 0, mode: 'single' },
      at: new Date().toISOString(),
    });
    out.push({
      phase: 'features', shape: 'clustered', rows, dim,
      config: { label: `concurrent qps, ${pooled.workers} workers` },
      metrics: { p50: round(1000 / multi, 2), p95: 0, qps: round(multi, 0), scanned: 0, rescored: 0, mode: 'workers' },
      at: new Date().toISOString(),
    });
    console.log(`  ${'concurrent qps, 1 process'.padEnd(34)} ${round(single, 0)} qps`);
    console.log(`  ${'concurrent qps, 2 workers'.padEnd(34)} ${round(multi, 0)} qps`);
    await pooled.close();
  }

  // write throughput on a scratch store
  {
    const scratch = path.join(os.tmpdir(), `ragforge-w-${rows}`);
    await fsp.rm(scratch, { recursive: true, force: true });
    await fsp.mkdir(path.join(scratch, 'segments'), { recursive: true });
    await writeManifest(scratch, emptyManifest(dim, 'cosine'));
    const w = await VectorStore.open({ dir: scratch });
    const batchSize = 500;
    const batches = 6;
    const t0 = performance.now();
    for (let b = 0; b < batches; b++) {
      const docs = Array.from({ length: batchSize }, (_, j) => ({ id: `w-${b}-${j}`, meta: { b } }));
      const v = new Float32Array(batchSize * dim);
      for (let k = 0; k < v.length; k++) v[k] = Math.sin(b * 1000 + k);
      await w.upsert(docs, v, { quantize: 'int8', dim });
    }
    const writeMs = performance.now() - t0;
    const docsWritten = batchSize * batches;
    const t1 = performance.now();
    const del = await w.delete({ filter: { b: { $gte: 0 } } });
    const delMs = performance.now() - t1;
    out.push({
      phase: 'features', shape: 'clustered', rows, dim,
      config: { label: 'upsert throughput (docs/s)' },
      metrics: { p50: round(writeMs / docsWritten * 1000, 1), p95: 0, qps: round(docsWritten / (writeMs / 1000), 0), scanned: docsWritten, rescored: 0, mode: 'write' },
      at: new Date().toISOString(),
    });
    out.push({
      phase: 'features', shape: 'clustered', rows, dim,
      config: { label: 'delete throughput (rows/s)' },
      metrics: { p50: round(delMs / Math.max(1, del.deleted) * 1000, 1), p95: 0, qps: round(del.deleted / (delMs / 1000), 0), scanned: del.deleted, rescored: 0, mode: 'delete' },
      at: new Date().toISOString(),
    });
    console.log(`  ${'upsert throughput'.padEnd(34)} ${round(docsWritten / (writeMs / 1000), 0)} docs/s (${round(writeMs / docsWritten * 1000, 1)} ms/doc)`);
    console.log(`  ${'delete throughput'.padEnd(34)} ${round(del.deleted / (delMs / 1000), 0)} rows/s`);
    await w.close();
    await fsp.rm(scratch, { recursive: true, force: true });
  }

  // cold load time
  {
    const t0 = performance.now();
    const fresh = await VectorStore.open({ dir: built.dir });
    const loadMs = performance.now() - t0;
    const rss = process.memoryUsage().rss;
    out.push({
      phase: 'features', shape: 'clustered', rows, dim,
      config: { label: 'cold load' },
      metrics: { p50: round(loadMs), p95: 0, qps: 0, scanned: built.bytes, rescored: rss, mode: 'load' },
      at: new Date().toISOString(),
    });
    console.log(`  ${'cold load'.padEnd(34)} ${round(loadMs)}ms  rss ${mb(rss)}  on-disk ${mb(built.bytes)}`);
    await fresh.close();
  }

  await store.close();
  return out;
}

async function phaseShapes(rows: number, dim: number): Promise<Row[]> {
  const out: Row[] = [];
  for (const shape of ['clustered', 'isotropic', 'skewed', 'neardup'] as Shape[]) {
    console.log(`  ${shape}:`);
    const queries = queriesFor(shape, rows, dim, 30);
    // one dataset per code type: a segment carries either int8 or 1-bit codes,
    // so comparing them needs separate builds (asking for a code the segment
    // does not have falls back to float32, which is why this matters)
    for (const mode of [false, 'int8', 'binary'] as (false | 'int8' | 'binary')[]) {
      const built = await build(shape, rows, dim, 8, 48, mode);
      const store = await VectorStore.open({ dir: built.dir });
      const t = await truth(store, queries, 10);
      const variants: { label: string; opts: Record<string, unknown>; tag: string }[] = [
        { label: `${mode || 'float32'} + rescore`, opts: { topCells: 8, rescore: 128 }, tag: mode || 'off' },
      ];
      if (mode) {
        variants.push({ label: `${mode}, no rescore`, opts: { topCells: 8, rescore: 0 }, tag: `${mode}-nr` });
        variants.push({ label: `${mode} dataset, exact path`, opts: { topCells: 8, quantize: 'off' }, tag: `${mode}-off` });
      }
      for (const v of variants) {
        const m = await measure(store, queries, v.opts, 10, t);
        out.push({
          phase: 'shapes',
          shape,
          rows,
          dim,
          config: { quantize: v.tag, topCells: 8, rescore: v.opts.rescore },
          metrics: { ...m, mode: m.mode },
          at: new Date().toISOString(),
        });
        console.log(
          `    ${v.label.padEnd(26)} p50=${String(m.p50).padStart(6)}ms  recall=${String(m.recall).padStart(5)}%  mode=${m.mode}`,
        );
      }
      await store.close();
      await fsp.rm(built.dir, { recursive: true, force: true });
    }
  }
  return out;
}

// ---------------------------------------------------------------- report

function optimal(rows: Row[]): { config: string; qps: number; recall: number } | null {
  const ok = rows.filter((r) => typeof r.metrics.recall === 'number' && (r.metrics.recall as number) >= 95);
  if (ok.length === 0) return null;
  ok.sort((a, b) => (b.metrics.qps as number) - (a.metrics.qps as number));
  const best = ok[0];
  return {
    config: `${best.config.quantize}, topCells=${best.config.topCells}, rescore=${best.config.rescore}`,
    qps: best.metrics.qps as number,
    recall: best.metrics.recall as number,
  };
}

async function report(): Promise<void> {
  const all = await loadResults();
  if (all.length === 0) throw new Error('no results yet — run a phase first');
  const sweep = all.filter((r) => r.phase === 'sweep');
  const features = all.filter((r) => r.phase === 'features');
  const shapes = all.filter((r) => r.phase === 'shapes');
  const lines: string[] = [];

  lines.push('# Benchmark results');
  lines.push('');
  lines.push('Generated by `node dist/bench/matrix.js --report` from `bench/results.json`.');
  lines.push('Every recall figure is measured against a full float32 scan of the same');
  lines.push('corpus, over out-of-sample queries. Re-run any table with the command');
  lines.push('shown above it.');
  lines.push('');

  if (shapes.length > 0) {
    const rows0 = shapes[0].rows;
    const dim0 = shapes[0].dim;
    lines.push(`## The same settings, four different data shapes (${rows0.toLocaleString()} x ${dim0})`);
    lines.push('');
    lines.push('```bash');
    lines.push(`node dist/bench/matrix.js --phase shapes --rows ${rows0} --dim ${dim0}`);
    lines.push('```');
    lines.push('');
    lines.push('| shape | quantisation | p50 | recall@10 | rows scored |');
    lines.push('|---|---|---|---|---|');
    for (const r of shapes) {
      lines.push(
        `| ${r.shape} | ${r.config.quantize} | ${r.metrics.p50} ms | ${r.metrics.recall}% | ${(r.metrics.scanned as number).toLocaleString()} |`,
      );
    }
    lines.push('');
    lines.push('This is the table to read before you trust any default: the same code,');
    lines.push('same parameters, and the recall moves by tens of points because the');
    lines.push('geometry of the data changed.');
    lines.push('');
  }

  if (sweep.length > 0) {
    const byShape = new Map<string, Row[]>();
    for (const r of sweep) {
      const key = `${r.shape}|${r.rows}|${r.dim}`;
      const list = byShape.get(key) ?? [];
      list.push(r);
      byShape.set(key, list);
    }
    for (const [key, list] of byShape) {
      const [shape, rows, dim] = key.split('|');
      lines.push(`## Sweep: ${shape}, ${Number(rows).toLocaleString()} x ${dim}`);
      lines.push('');
      lines.push('```bash');
      lines.push(`node dist/bench/matrix.js --phase sweep --rows ${rows} --dim ${dim} --shape ${shape}`);
      lines.push('```');
      lines.push('');
      lines.push('| quantisation | topCells | rescore | p50 | p95 | qps | recall@10 | rows scored |');
      lines.push('|---|---|---|---|---|---|---|---|');
      const grid = list.filter((r) => (r.config.topCells as number) <= 32);
      for (const r of grid) {
        lines.push(
          `| ${r.config.quantize} | ${r.config.topCells} | ${r.config.rescore} | ${r.metrics.p50} ms | ${r.metrics.p95} ms | ` +
            `${r.metrics.qps} | ${r.metrics.recall}% | ${(r.metrics.scanned as number).toLocaleString()} |`,
        );
      }
      const binary = list.filter((r) => r.config.quantize === 'binary' && (r.config.topCells as number) === 8);
      if (binary.length > 1) {
        lines.push('');
        lines.push('Binary quantisation, rescore depth (topCells fixed at 8):');
        lines.push('');
        lines.push('| rescore | p50 | recall@10 | candidates rescored |');
        lines.push('|---|---|---|---|');
        for (const r of binary) {
          lines.push(`| ${r.config.rescore} | ${r.metrics.p50} ms | ${r.metrics.recall}% | ${r.metrics.rescored} |`);
        }
      }
      const best = optimal(list);
      if (best) {
        lines.push('');
        lines.push(
          `**Optimal here** (highest qps at recall@10 >= 95%): \`${best.config}\` — ` +
            `${best.qps} qps at ${best.recall}% recall.`,
        );
      }
      lines.push('');
    }
  }

  if (features.length > 0) {
    const rows0 = features[0].rows;
    const dim0 = features[0].dim;
    lines.push(`## Feature cost (${rows0.toLocaleString()} x ${dim0})`);
    lines.push('');
    lines.push('```bash');
    lines.push(`node dist/bench/matrix.js --phase features --rows ${rows0} --dim ${dim0}`);
    lines.push('```');
    lines.push('');
    lines.push('| operation | p50 | p95 | qps |');
    lines.push('|---|---|---|---|');
    for (const r of features) {
      lines.push(`| ${r.config.label} | ${r.metrics.p50} ms | ${r.metrics.p95} ms | ${r.metrics.qps} |`);
    }
    lines.push('');
  }

  lines.push('## Sources for the tuning advice');
  lines.push('');
  lines.push('- NVIDIA cuVS, *Tuning Indexes* — IVF knobs (lists, probes, quantisation,');
  lines.push('  refinement), and the rule to tune against exact ground truth and then');
  lines.push('  validate on held-out queries.');
  lines.push('- Timescale pg_vectorsearch, `docs/tuning.md` — defaults target ~0.95');
  lines.push('  recall@10; a third of the automatic probe count buys ~0.90 recall at');
  lines.push('  several times the throughput.');
  lines.push('- raggio, *Vector indexing* — measured IVF vs flat scan at 553k and 2.2M:');
  lines.push('  indexing is not worth it below ~1M vectors, and large filtered searches');
  lines.push('  can get slower with IVF.');
  lines.push('- Qdrant, *Quantization* — scalar quantisation is 4x with under ~1% error;');
  lines.push('  binary is 32x and needs rescoring, with 3x oversampling as the starting');
  lines.push('  point; binary suits high-dimensional, centered distributions.');
  lines.push('- EnterpriseDB, *Measuring recall* — how to measure recall honestly, and');
  lines.push('  that the target depends on the use case (0.8 exploratory, 0.95+ for');
  lines.push('  near-exact needs).');
  lines.push('');

  const out = path.join(__dirname, '..', '..', 'docs', 'BENCHMARKS.md');
  await fsp.mkdir(path.dirname(out), { recursive: true });
  await fsp.writeFile(out, `${lines.join('\n')}\n`);
  console.log(`wrote ${out} (${all.length} measurements)`);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const phase = flag(argv, 'phase', 'report');
  const rows = Number(flag(argv, 'rows', '200000'));
  const dim = Number(flag(argv, 'dim', '128'));
  const shape = flag(argv, 'shape', 'clustered') as Shape;

  console.log(`\nragforge matrix  phase=${phase}  rows=${rows}  dim=${dim}  shape=${shape}  ${os.cpus().length} cores\n`);

  let produced: Row[] = [];
  if (phase === 'sweep') produced = await phaseSweep(rows, dim, shape);
  else if (phase === 'features') produced = await phaseFeatures(rows, dim);
  else if (phase === 'shapes') produced = await phaseShapes(rows, dim);
  else if (phase === 'report') {
    await report();
    return;
  } else throw new Error(`unknown phase ${phase}`);

  await saveRows(produced);
  console.log(`\nsaved ${produced.length} measurements to bench/results.json`);
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
