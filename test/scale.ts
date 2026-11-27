/**
 * Scale probe: how big can one process get before it stops being comfortable,
 * and what would a trillion vectors actually take.
 *
 *   node dist/test/scale.js --rows 500000 --dim 128 --segments 20 --nlist 64
 *   node dist/test/scale.js --rows 500000 --dim 128 --dir /tmp/big --reuse
 *
 * Prints build time, on-disk size, load time, resident memory, latency at k=10
 * with the recall that latency was measured at, and the storage arithmetic for
 * larger corpora.
 */

import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { generateCorpus } from '../src/corpus';
import { writeSegment } from '../src/segment';
import { VectorStore, emptyManifest, writeManifest } from '../src/store';
import type { Manifest } from '../src/types';

function flag(argv: string[], name: string, fallback: string): string {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
}

const mb = (bytes: number): string => `${(bytes / 1024 / 1024).toFixed(1)} MB`;
const gb = (bytes: number): string => `${(bytes / 1024 ** 3).toFixed(1)} GB`;
const tb = (bytes: number): string => `${(bytes / 1024 ** 4).toFixed(1)} TB`;
const pb = (bytes: number): string => `${(bytes / 1024 ** 5).toFixed(1)} PB`;

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const rows = Number(flag(argv, 'rows', '500000'));
  const dim = Number(flag(argv, 'dim', '128'));
  const segments = Number(flag(argv, 'segments', '20'));
  const nlist = Number(flag(argv, 'nlist', '64'));
  const reuse = argv.includes('--reuse');
  const dir = flag(argv, 'dir', path.join(os.tmpdir(), `ragforge-scale-${rows}-${dim}`));

  console.log(`\nragforge scale probe  node ${process.version}  ${os.cpus().length} cores  ${gb(os.totalmem())} RAM`);
  console.log(`target: ${rows.toLocaleString()} rows x ${dim} dims, ${segments} segments, nlist ${nlist}\n`);

  if (!reuse) {
    await fsp.rm(dir, { recursive: true, force: true });
    await fsp.mkdir(path.join(dir, 'segments'), { recursive: true });
    const t0 = performance.now();
    const manifest: Manifest = emptyManifest(dim, 'cosine');
    const per = Math.ceil(rows / segments);
    const clusters = Math.max(64, Math.round(rows / 2000));
    const { docs, vectors } = generateCorpus({ count: rows, dim, clusters, spread: 0.5, seed: 5 });
    console.log(`generated ${rows.toLocaleString()} vectors in ${((performance.now() - t0) / 1000).toFixed(1)}s`);

    for (let s = 0; s < segments; s++) {
      const from = s * per;
      const to = Math.min(rows, from + per);
      if (to <= from) break;
      const ts = performance.now();
      const entry = await writeSegment({
        dir,
        id: `seg-${String(s).padStart(4, '0')}`,
        dim,
        metric: 'cosine',
        docs: docs.slice(from, to),
        vectors: new Float32Array(vectors.subarray(from * dim, to * dim)),
        nlist,
        binary: true,
        quantize: 'int8',
      });
      manifest.segments.push(entry);
      console.log(
        `  ${entry.id}  rows=${entry.count.toLocaleString()}  ${mb(entry.bytes ?? 0)}  ` +
          `(${((performance.now() - ts) / 1000).toFixed(1)}s)`,
      );
    }
    await writeManifest(dir, manifest);
    console.log(`build total ${((performance.now() - t0) / 1000).toFixed(1)}s`);
  }

  const manifest = JSON.parse(await fsp.readFile(path.join(dir, 'manifest.json'), 'utf8')) as Manifest;
  const onDisk = manifest.segments.reduce((a, s) => a + (s.bytes ?? 0), 0);
  const vectorBytes = manifest.segments.reduce((a, s) => a + s.count * dim * 4, 0);
  const codeBytes = manifest.segments.reduce((a, s) => a + s.count * dim, 0);

  const t0 = performance.now();
  const store = await VectorStore.open({ dir });
  const loadMs = performance.now() - t0;
  const rssAfterLoad = process.memoryUsage().rss;

  // queries from the same generator stream, out of sample
  const qc = generateCorpus({ count: rows + 60, dim, clusters: Math.max(64, Math.round(rows / 2000)), spread: 0.5, seed: 5 });
  const queries: number[][] = [];
  for (let i = 0; i < 40; i++) {
    const off = (rows + i) * dim;
    queries.push(Array.from(qc.vectors.subarray(off, off + dim)));
  }

  // recall against a full float32 scan, on 5 queries
  let hit = 0;
  let total = 0;
  for (let i = 0; i < 5; i++) {
    const exact = await store.search({ vector: queries[i], k: 10, exact: true, quantize: 'off' });
    const truth = new Set(exact.hits.map((h) => h.id));
    const approx = await store.search({ vector: queries[i], k: 10 });
    for (const h of approx.hits) if (truth.has(h.id)) hit++;
    total += approx.hits.length;
  }
  const recall = (hit / total) * 100;

  for (let i = 0; i < 10; i++) await store.search({ vector: queries[i], k: 10 });
  const lat: number[] = [];
  let scanned = 0;
  for (let i = 0; i < 60; i++) {
    const t = performance.now();
    const r = await store.search({ vector: queries[i % queries.length], k: 10 });
    lat.push(performance.now() - t);
    scanned += r.timings.scanned;
  }
  lat.sort((a, b) => a - b);
  const p50 = lat[Math.floor(lat.length / 2)];
  const p95 = lat[Math.floor(lat.length * 0.95)];
  const rssNow = process.memoryUsage().rss;

  const perVector = vectorBytes / rows + codeBytes / rows;
  console.log('\nresult');
  console.log(`  rows                 ${rows.toLocaleString()}`);
  console.log(`  on disk              ${gb(onDisk)}`);
  console.log(`  vectors (float32)    ${gb(vectorBytes)}`);
  console.log(`  int8 codes           ${gb(codeBytes)}`);
  console.log(`  load time            ${(loadMs / 1000).toFixed(2)}s`);
  console.log(`  rss after load       ${gb(rssAfterLoad)}`);
  console.log(`  rss while serving    ${gb(rssNow)}`);
  console.log(`  p50 / p95 (k=10)     ${p50.toFixed(2)}ms / ${p95.toFixed(2)}ms`);
  console.log(`  throughput           ${(1000 / p50).toFixed(0)} qps single process`);
  console.log(`  rows scored / query  ${Math.round(scanned / 60).toLocaleString()}`);
  console.log(`  recall@10            ${recall.toFixed(1)}%`);
  console.log(`  bytes per vector     ${Math.round(perVector)} (float32 ${dim * 4} + int8 ${dim})`);

  const targets = [1e6, 1e8, 1e9, 1e12];
  console.log('\nwhat larger corpora would take (same dim and bytes per vector)');
  for (const t of targets) {
    const bytes = t * perVector;
    const nodes = Math.ceil(bytes / (2 * 1024 ** 3)); // 2 GB of vectors per node, this box's practical ceiling
    console.log(
      `  ${t.toExponential(0).padStart(5)} vectors  ${(bytes < 1024 ** 4 ? gb(bytes) : bytes < 1024 ** 5 ? tb(bytes) : pb(bytes)).padStart(9)}` +
        `  ~${nodes.toLocaleString()} nodes at 2 GB of vectors each`,
    );
  }

  await store.close();
  if (!argv.includes('--keep')) await fsp.rm(dir, { recursive: true, force: true });
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
