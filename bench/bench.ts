/**
 * Benchmark: build, load, recall, sequential QPS, and HTTP throughput at a
 * given concurrency — with one process and with worker threads.
 *
 *   node dist/bench/bench.js --count 100000 --dim 128 --segments 10
 */

import http from 'node:http';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { gaussian, mulberry32 } from '../src/math';
import { generateCorpus } from '../src/corpus';
import { defaultNlist, writeSegment } from '../src/segment';
import { VectorStore, emptyManifest, writeManifest } from '../src/store';
import { createServer } from '../src/server';
import type { Manifest } from '../src/types';

function flag(argv: string[], name: string, fallback: string): string {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
}

function fmt(n: number, digits = 1): string {
  return n.toFixed(digits);
}

function mb(bytes: number): string {
  return `${fmt(bytes / (1024 * 1024))} MB`;
}

interface Built {
  dir: string;
  dim: number;
  count: number;
  buildMs: number;
  bytes: number;
}

async function build(
  dir: string,
  count: number,
  dim: number,
  segments: number,
  clusters: number,
  spread: number,
  quantize: false | 'int8' | 'binary',
): Promise<Built> {
  await fsp.rm(dir, { recursive: true, force: true });
  await fsp.mkdir(path.join(dir, 'segments'), { recursive: true });
  const { docs, vectors } = generateCorpus({ count, dim, clusters, spread, seed: 3 });
  const manifest: Manifest = emptyManifest(dim, 'cosine');
  const per = Math.ceil(count / segments);
  const t0 = performance.now();
  let bytes = 0;

  for (let s = 0; s < segments; s++) {
    const from = s * per;
    const to = Math.min(count, from + per);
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
    bytes += entry.bytes ?? 0;
    process.stdout.write(
      `  ${entry.id}  rows=${entry.count}  nlist=${entry.nlist}  ${mb(entry.bytes ?? 0)}` +
        `${entry.binary ? '  1-bit' : entry.quantized ? '  int8' : ''}\n`,
    );
  }
  await writeManifest(dir, manifest);
  return { dir, dim, count, buildMs: performance.now() - t0, bytes };
}

/** load generator using node:http + a keep-alive agent, so `concurrency`
 *  requests are genuinely in flight at the same time */
async function httpLoad(
  base: string,
  queries: number[][],
  k: number,
  concurrency: number,
): Promise<{ qps: number; mean: number; p50: number; p99: number }> {
  const agent = new http.Agent({ keepAlive: true, maxSockets: concurrency });
  const port = Number(new URL(base).port);
  let next = 0;
  const lat: number[] = [];

  const one = (): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      const i = next++;
      if (i >= queries.length) {
        resolve();
        return;
      }
      const body = JSON.stringify({ vector: queries[i], k });
      const t = performance.now();
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port,
          path: '/search',
          method: 'POST',
          agent,
          headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
        },
        (res) => {
          res.resume();
          res.on('end', () => {
            lat.push(performance.now() - t);
            resolve();
          });
        },
      );
      req.on('error', reject);
      req.end(body);
    });

  const t0 = performance.now();
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (next < queries.length) await one();
    }),
  );
  const ms = performance.now() - t0;
  agent.destroy();

  lat.sort((a, b) => a - b);
  const pick = (q: number): number => lat[Math.min(lat.length - 1, Math.floor(q * lat.length))];
  const mean = lat.reduce((a, b) => a + b, 0) / (lat.length || 1);
  return { qps: (lat.length / ms) * 1000, mean, p50: pick(0.5), p99: pick(0.99) };
}

/** start the real server binary as a child process, so the load generator
 *  does not share an event loop with the thing it is measuring */
async function startServer(dir: string, workers: number, port: number): Promise<ChildProcess> {
  const proc = spawn(
    process.execPath,
    [
      path.join(__dirname, '..', 'src', 'server.js'),
      '--dir',
      dir,
      '--port',
      String(port),
      '--host',
      '127.0.0.1',
      '--workers',
      String(workers),
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  await new Promise<void>((resolve, reject) => {
    let buf = '';
    const onData = (chunk: Buffer): void => {
      buf += chunk.toString();
      if (buf.includes('listening')) resolve();
    };
    proc.stdout?.on('data', onData);
    proc.stderr?.on('data', (c: Buffer) => {
      buf += c.toString();
    });
    proc.once('exit', (code) => reject(new Error(`server exited early (${code}): ${buf}`)));
    setTimeout(() => reject(new Error(`server did not start: ${buf}`)), 30000);
  });
  return proc;
}

async function stopServer(proc: ChildProcess): Promise<void> {
  await new Promise<void>((resolve) => {
    proc.once('exit', () => resolve());
    proc.kill('SIGTERM');
    setTimeout(() => {
      proc.kill('SIGKILL');
      resolve();
    }, 4000);
  });
}

async function runHttpPhase(
  label: string,
  dir: string,
  workers: number,
  queries: number[][],
  k: number,
  concurrency: number,
  port: number,
): Promise<void> {
  const proc = await startServer(dir, workers, port);
  const base = `http://127.0.0.1:${port}`;
  await httpLoad(base, queries.slice(0, Math.min(40, queries.length)), k, concurrency); // warm up
  const r = await httpLoad(base, queries, k, concurrency);
  console.log(
    `  ${label.padEnd(22)} qps=${fmt(r.qps, 0).padStart(5)}  p50=${fmt(r.p50, 1)}ms  p99=${fmt(r.p99, 1)}ms  ` +
      `in-flight=${fmt((r.qps * r.mean) / 1000, 1)}/${concurrency}  (n=${queries.length})`,
  );
  await stopServer(proc);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const count = Number(flag(argv, 'count', '100000'));
  const dim = Number(flag(argv, 'dim', '128'));
  const segments = Number(flag(argv, 'segments', '10'));
  const nq = Number(flag(argv, 'queries', '200'));
  const concurrency = Number(flag(argv, 'concurrency', '16'));
  const k = Number(flag(argv, 'k', '10'));
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'ragforge-bench-'));
  const dir = path.join(root, 'data');

  console.log(`\nragforge benchmark  node ${process.version}  ${os.cpus().length} cores  ${os.totalmem() / 1024 ** 3 | 0} GB\n`);
  const clusters = Number(flag(argv, 'clusters', String(Math.max(8, Math.round(count / 500)))));
  const spread = Number(flag(argv, 'spread', '0.5'));
  const qflag = flag(argv, 'quantize', 'binary');
  const quantize: false | 'int8' | 'binary' = qflag === 'false' ? false : (qflag as 'int8' | 'binary');
  console.log(
    `build: ${count} rows x ${dim} dims into ${segments} segment files ` +
      `(${clusters} clusters, spread ${spread}, quantize=${quantize || 'off'})`,
  );
  const built = await build(dir, count, dim, segments, clusters, spread, quantize);
  console.log(
    `  build=${fmt(built.buildMs / 1000, 2)}s  on-disk=${mb(built.bytes)}  vectors-in-ram=${mb(count * dim * 4)}\n`,
  );

  // queries from the same generator stream, out of sample
  const qc = generateCorpus({ count: count + nq + 10, dim, clusters, spread, seed: 3 });
  const queries: number[][] = [];
  for (let i = 0; i < nq; i++) {
    const off = (count + i) * dim;
    queries.push(Array.from(qc.vectors.subarray(off, off + dim)));
  }

  console.log('load');
  let t0 = performance.now();
  const store = await VectorStore.open({ dir });
  const loadSingle = performance.now() - t0;
  console.log(`  single process            ${fmt(loadSingle / 1000, 2)}s`);

  t0 = performance.now();
  const pooled = await VectorStore.open({ dir, workers: Math.max(2, Math.min(4, os.cpus().length)) });
  const loadPooled = performance.now() - t0;
  console.log(`  ${pooled.workers} worker threads           ${fmt(loadPooled / 1000, 2)}s\n`);

  const sample = Math.min(20, queries.length);
  console.log(`search quality (k=${k}, exact scan as ground truth, ${sample} queries)`);
  const truth: Set<string>[] = [];
  for (let i = 0; i < sample; i++) {
    // ground truth is always a full float32 scan, never a quantised one
    const exact = await store.search({ vector: queries[i], k, exact: true, quantize: 'off' });
    truth.push(new Set(exact.hits.map((h) => h.id)));
  }
  // out-of-distribution queries: same vectors plus noise, the realistic case
  // when a user query does not land neatly inside one cluster
  const rnd = mulberry32(17);
  const noisy = queries.slice(0, sample).map((q) => {
    const v = q.map((x) => x + gaussian(rnd) * 0.5);
    const n = Math.sqrt(v.reduce((a, x) => a + x * x, 0)) || 1;
    return v.map((x) => x / n);
  });
  const truthNoisy: Set<string>[] = [];
  for (let i = 0; i < noisy.length; i++) {
    const exact = await store.search({ vector: noisy[i], k, exact: true, quantize: 'off' });
    truthNoisy.push(new Set(exact.hits.map((h) => h.id)));
  }

  console.log('  topCells   recall@k   noisy recall   rows scored   % of corpus');
  for (const cells of [2, 4, 8, 16, 32]) {
    let hit = 0;
    let hitN = 0;
    let total = 0;
    let scanned = 0;
    for (let i = 0; i < sample; i++) {
      const r = await store.search({ vector: queries[i], k, topCells: cells });
      for (const h of r.hits) if (truth[i].has(h.id)) hit++;
      total += r.hits.length;
      scanned += r.timings.scanned;
      const rn = await store.search({ vector: noisy[i], k, topCells: cells });
      for (const h of rn.hits) if (truthNoisy[i].has(h.id)) hitN++;
    }
    const rows = scanned / sample;
    console.log(
      `  ${String(cells).padStart(6)}   ${fmt((hit / total) * 100, 1).padStart(6)}%   ` +
        `${fmt((hitN / total) * 100, 1).padStart(10)}%   ${fmt(rows, 0).padStart(11)}   ${fmt((rows / count) * 100, 2).padStart(10)}%`,
    );
  }
  console.log();

  // ---- float32 vs int8 + rescore, same data, same queries ----
  const latRun = async (opts: Record<string, unknown>, n: number): Promise<{ p50: number; p95: number; qps: number }> => {
    for (let i = 0; i < 20; i++) await store.search({ vector: queries[i % queries.length], k, ...opts });
    const lat: number[] = [];
    for (let i = 0; i < n; i++) {
      const t = performance.now();
      await store.search({ vector: queries[i % queries.length], k, ...opts });
      lat.push(performance.now() - t);
    }
    lat.sort((a, b) => a - b);
    const p50 = lat[Math.floor(lat.length / 2)];
    return { p50, p95: lat[Math.floor(lat.length * 0.95)], qps: 1000 / p50 };
  };

  const recallRun = async (opts: Record<string, unknown>): Promise<number> => {
    let hit = 0;
    let total = 0;
    for (let i = 0; i < noisy.length; i++) {
      const r = await store.search({ vector: noisy[i], k, ...opts });
      for (const h of r.hits) if (truthNoisy[i].has(h.id)) hit++;
      total += r.hits.length;
    }
    return (hit / total) * 100;
  };

  console.log('quantisation A/B (same data, same noisy queries, single process)');
  console.log('  mode                          p50      p95      qps    recall@k');
  const tag = quantize === 'binary' ? 'binary' : quantize === 'int8' ? 'int8' : 'quantised';
  const modes: { label: string; opts: Record<string, unknown> }[] = [
    { label: 'float32 (quantize off)', opts: { quantize: 'off' } },
    { label: `${tag}, no rescore`, opts: { rescore: 0 } },
    { label: `${tag} + rescore 4`, opts: { rescore: 4 } },
    { label: `${tag} + rescore 8`, opts: { rescore: 8 } },
    { label: `${tag} + rescore 32`, opts: { rescore: 32 } },
  ];
  for (const m of modes) {
    const l = await latRun(m.opts, 120);
    const rec = await recallRun(m.opts);
    console.log(
      `  ${m.label.padEnd(30)}${fmt(l.p50, 2).padStart(5)}ms  ${fmt(l.p95, 2).padStart(5)}ms  ` +
        `${fmt(l.qps, 0).padStart(5)}  ${fmt(rec, 1).padStart(8)}%`,
    );
  }
  console.log();

  console.log('latency (single process, sequential, warm, default options)');
  const base = await latRun({}, 120);
  console.log(
    `  p50=${fmt(base.p50, 2)}ms  p95=${fmt(base.p95, 2)}ms  -> ${fmt(base.qps, 0)} qps single-threaded\n`,
  );

  console.log(`http throughput (one port, ${nq} queries, concurrency ${concurrency})`);
  await runHttpPhase('1 process', dir, 0, queries, k, concurrency, 18081);
  await runHttpPhase(`${pooled.workers} worker threads`, dir, pooled.workers, queries, k, concurrency, 18082);
  console.log();

  console.log('memory');
  const mem = process.memoryUsage();
  console.log(`  rss=${mb(mem.rss)}  heapUsed=${mb(mem.heapUsed)}  external=${mb(mem.external)}\n`);

  await store.close();
  await pooled.close();
  await fsp.rm(root, { recursive: true, force: true });
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
