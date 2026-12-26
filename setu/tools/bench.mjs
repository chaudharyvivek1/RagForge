#!/usr/bin/env node
// setu/tools/bench.mjs — performance benchmark: Setu port vs the TypeScript original.
//
// Builds setu/math.setu with setuc (--target js), appends an export list to the emitted
// module, imports both it and dist/src/math.js, and times the same workloads on both.
//
//   node setu/tools/bench.mjs [--setuc <path to setuc cli.js>] [--runs 3]
//
// The Setu port works on plain JS arrays (list[float]); the TS original works on
// Float32Array. Both are timed on the same numbers, so the ratio is the price of the
// port, not a different workload.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

function findSetuc() {
  if (process.argv.includes('--setuc')) return arg('--setuc');
  if (process.env.SETUC_CLI) return process.env.SETUC_CLI;
  const sibling = path.resolve(ROOT, '..', 'setu-forge', 'dist', 'src', 'cli.js');
  if (existsSync(sibling)) return sibling;
  return 'setuc';
}

const setuc = findSetuc();
const runs = Number(arg('--runs', '3'));

const tsMathPath = path.join(ROOT, 'dist', 'src', 'math.js');
if (!existsSync(tsMathPath)) {
  console.error('dist/src/math.js is missing — run `npm run build` in the repo root first.');
  process.exit(2);
}

// ---- build the Setu port to JS and make its functions importable ----
const buildDir = path.join(ROOT, 'setu', '.build');
mkdirSync(buildDir, { recursive: true });
const setuJs = path.join(buildDir, 'math.mjs');
const built = spawnSync(
  process.execPath,
  [setuc, 'build', path.join(ROOT, 'setu', 'math.setu'), '--target', 'js', '--out', setuJs],
  { encoding: 'utf8' },
);
if (built.status !== 0 || !existsSync(setuJs)) {
  console.error('setuc build failed');
  console.error((built.stderr || built.stdout || '').split('\n').slice(0, 20).join('\n'));
  process.exit(1);
}

const EXPORTS = [
  'dot_off', 'l2_sq_off', 'normalize_at', 'normalize_vec', 'to_float32', 'score_row',
  'min_max', 'mmr_select', 'mulberry32', 'gaussian', 'int_dot_off', 'quantize_int8',
  'popcount32', 'words_for', 'pack_bits', 'hamming_off', 'topk_new', 'topk_push',
  'topk_results', 'topk_size', 'topk_worst', 'Metric',
];
writeFileSync(setuJs, readFileSync(setuJs, 'utf8') + `\nexport { ${EXPORTS.join(', ')} };\n`);

const ts = await import(pathToFileURL(tsMathPath).href);
const log = console.log;
console.log = () => {};
const setu = await import(pathToFileURL(setuJs).href + `?t=${Date.now()}`);
console.log = log;

// ---- timing helper: warm up, then best of `runs` ----
function time(fn, runs_ = runs) {
  for (let i = 0; i < 2; i++) fn(); // warm up
  let best = Infinity;
  for (let i = 0; i < runs_; i++) {
    const t0 = process.hrtime.bigint();
    fn();
    const dt = Number(process.hrtime.bigint() - t0) / 1e6;
    if (dt < best) best = dt;
  }
  return best;
}

const DIM = 128;
const a = Array.from({ length: DIM }, (_, i) => Math.sin(i + 1));
const b = Array.from({ length: DIM }, (_, i) => Math.cos(i + 1));
const aF = Float32Array.from(a);
const bF = Float32Array.from(b);
const ia = Int8Array.from(a.map((x) => Math.round(x * 100)));
const ib = Int8Array.from(b.map((x) => Math.round(x * 100)));
const iaArr = Array.from(ia);
const ibArr = Array.from(ib);
const packed = ts.packBits(a, DIM);
const packedArr = Array.from(packed);
const qIn = a.slice();

const N_DOT = 20000;
const N_PRNG = 2000;
const N_PACK = 20000;
const N_QUANT = 20000;

const workloads = [
  {
    name: `dot_off (dim ${DIM}) x${N_DOT}`,
    ts: () => { let s = 0; for (let i = 0; i < N_DOT; i++) s += ts.dotOff(aF, 0, bF, 0, DIM); return s; },
    setu: () => { let s = 0; for (let i = 0; i < N_DOT; i++) s += setu.dot_off(a, 0, b, 0, DIM); return s; },
  },
  {
    name: `l2_sq_off (dim ${DIM}) x${N_DOT}`,
    ts: () => { let s = 0; for (let i = 0; i < N_DOT; i++) s += ts.l2SqOff(aF, 0, bF, DIM); return s; },
    setu: () => { let s = 0; for (let i = 0; i < N_DOT; i++) s += setu.l2_sq_off(a, 0, b, DIM); return s; },
  },
  {
    name: `mulberry32 x${N_PRNG}`,
    ts: () => { const r = ts.mulberry32(7); let s = 0; for (let i = 0; i < N_PRNG; i++) s += r(); return s; },
    setu: () => { const r = setu.mulberry32(7); let s = 0; for (let i = 0; i < N_PRNG; i++) s += r(); return s; },
  },
  {
    name: `gaussian x${N_PRNG}`,
    ts: () => { const r = ts.mulberry32(7); let s = 0; for (let i = 0; i < N_PRNG; i++) s += ts.gaussian(r); return s; },
    setu: () => { const r = setu.mulberry32(7); let s = 0; for (let i = 0; i < N_PRNG; i++) s += setu.gaussian(r); return s; },
  },
  {
    name: `pack_bits (dim ${DIM}) x${N_PACK}`,
    ts: () => { let s = 0; for (let i = 0; i < N_PACK; i++) s += ts.packBits(a, DIM)[0]; return s; },
    setu: () => { let s = 0; for (let i = 0; i < N_PACK; i++) s += setu.pack_bits(a, DIM)[0]; return s; },
  },
  {
    name: `hamming_off (dim ${DIM}) x${N_PACK}`,
    ts: () => { let s = 0; for (let i = 0; i < N_PACK; i++) s += ts.hammingOff(packed, 0, packed, packed.length); return s; },
    setu: () => { let s = 0; for (let i = 0; i < N_PACK; i++) s += setu.hamming_off(packedArr, 0, packedArr, packedArr.length); return s; },
  },
  {
    name: `quantize_int8 (dim ${DIM}) x${N_QUANT}`,
    ts: () => { let s = 0; for (let i = 0; i < N_QUANT; i++) s += ts.quantizeInt8(qIn).scale; return s; },
    setu: () => { let s = 0; for (let i = 0; i < N_QUANT; i++) s += setu.quantize_int8(qIn).scale; return s; },
  },
  {
    name: `int_dot_off (dim ${DIM}) x${N_DOT}`,
    ts: () => { let s = 0; for (let i = 0; i < N_DOT; i++) s += ts.intDotOff(ia, 0, ib, DIM); return s; },
    setu: () => { let s = 0; for (let i = 0; i < N_DOT; i++) s += setu.int_dot_off(iaArr, 0, ibArr, DIM); return s; },
  },
  {
    name: `TopK push (k=10, 2000 scores) x20`,
    ts: () => {
      let s = 0;
      for (let r = 0; r < 20; r++) {
        const h = new ts.TopK(10);
        for (let i = 0; i < 2000; i++) h.push((i * 37 % 1000) / 1000, i);
        s += h.worst;
      }
      return s;
    },
    setu: () => {
      let s = 0;
      for (let r = 0; r < 20; r++) {
        const h = setu.topk_new(10);
        for (let i = 0; i < 2000; i++) setu.topk_push(h, (i * 37 % 1000) / 1000, i);
        s += setu.topk_worst(h);
      }
      return s;
    },
  },
];

const pad = (s, n) => String(s).padEnd(n);
const padL = (s, n) => String(s).padStart(n);

console.log(`\nSetu port vs TypeScript original — best of ${runs} runs, Node ${process.version}\n`);
console.log(pad('workload', 40) + padL('TS ms', 10) + padL('Setu ms', 10) + padL('ratio', 9));
console.log('-'.repeat(70));
const fmt = (ms) => (ms >= 1 ? ms.toFixed(1) : ms.toFixed(3));
let logSum = 0;
for (const w of workloads) {
  const tTs = time(w.ts);
  const tSetu = time(w.setu);
  const ratio = tSetu / Math.max(tTs, 0.0001);
  logSum += Math.log(ratio);
  console.log(pad(w.name, 40) + padL(fmt(tTs), 10) + padL(fmt(tSetu), 10) + padL(ratio.toFixed(2) + 'x', 9));
}
console.log('-'.repeat(70));
console.log(pad('geometric mean ratio over the workloads', 40) + padL(Math.exp(logSum / workloads.length).toFixed(2) + 'x', 29));
console.log('\nNote: the Setu port runs on plain JS arrays; the TS original uses Float32Array.');
console.log('Bitwise operators and the std.math prelude (sqrt, ln, cos, floor, round, abs, min, max)');
console.log('are native in setuc now, so the port uses them directly.');
