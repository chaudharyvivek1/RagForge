#!/usr/bin/env node
// setu/tools/diff.mjs — differential check for the Setu port.
//
// Runs the same inputs through the TypeScript original (dist/src/math.js,
// built with `npm run build`) and through setu/math.setu (compiled and run by
// setuc), and compares the printed values line by line.
//
//   node setu/tools/diff.mjs [--setuc <path to setuc cli.js>]
//
// The setuc CLI defaults to $SETUC_CLI, then to `setuc` on PATH, then to a
// sibling checkout ../setu-forge/dist/src/cli.js.

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');

function findSetuc() {
  const i = process.argv.indexOf('--setuc');
  if (i > 0 && process.argv[i + 1]) return process.argv[i + 1];
  if (process.env.SETUC_CLI) return process.env.SETUC_CLI;
  const sibling = path.resolve(ROOT, '..', 'setu-forge', 'dist', 'src', 'cli.js');
  if (existsSync(sibling)) return sibling;
  return 'setuc';
}

const setuc = findSetuc();
const mathPath = path.join(ROOT, 'dist', 'src', 'math.js');
if (!existsSync(mathPath)) {
  console.error('dist/src/math.js is missing — run `npm run build` in the repo root first.');
  process.exit(2);
}

const m = await import(pathToFileURL(mathPath).href);
const { dotOff, l2SqOff, scoreRow, normalizeVec, minMax, TopK, mmrSelect, mulberry32,
        gaussian, intDotOff, quantizeInt8, popcount32, wordsFor, packBits, hammingOff } = m;

// ---- the same sequence setu/math.setu prints in its demo section ----
const a = Float32Array.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
const b = Float32Array.from([10, 9, 8, 7, 6, 5, 4, 3, 2, 1]);
const expected = [];
const push = (v) => expected.push(String(v));

push(dotOff(a, 0, b, 0, 10));
push(l2SqOff(a, 0, b, 10));
push(scoreRow(a, 0, b, 10, 'cosine'));
push(scoreRow(a, 0, b, 10, 'euclidean'));

const nv = normalizeVec(a);
push(nv[0]);
push(nv[9]);

const mm = minMax([3, 1, 4, 1.5, 9]);
push(mm[0]);
push(mm[4]);

const heap = new TopK(3);
heap.push(0.5, 1);
heap.push(0.9, 2);
heap.push(0.1, 3);
heap.push(0.7, 4);
heap.push(0.95, 5);
push(heap.size);
push(heap.worst);
for (const e of heap.results()) {
  push(e.id);
  push(e.score);
}

const cands = [
  { score: 1.0, vector: Float32Array.from([1, 0, 0]) },
  { score: 0.9, vector: Float32Array.from([1, 0, 0]) },
  { score: 0.8, vector: Float32Array.from([0, 1, 0]) },
  { score: 0.7, vector: Float32Array.from([0, 0, 1]) },
];
for (const i of mmrSelect(cands, 3, 0.7)) push(i);

const rnd = mulberry32(7);
for (let k = 0; k < 5; k++) push(rnd());

push(gaussian(mulberry32(11)));
push(gaussian(mulberry32(11)));

push(intDotOff(Int8Array.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]), 0,
               Int8Array.from([10, 9, 8, 7, 6, 5, 4, 3, 2, 1]), 10));

const q = quantizeInt8([0.5, -1.0, 0.25, 0.0, 0.75]);
push(q.scale);
push(q.codes[0]);
push(q.codes[1]);
push(q.codes[4]);

push(popcount32(255));
push(popcount32(4294967295));
push(popcount32(0));
push(wordsFor(128));
push(wordsFor(33));

const pk = packBits([0.5, -0.5, 0.0, 1.0, -1.0, 2.0, -2.0, 3.0, -3.0, 4.0], 10);
push(pk[0]);
const pk2 = packBits([-1, -1, -1, -1], 4);
push(pk2[0]);
push(hammingOff(pk, 0, pk2, 1));

// ---- run the Setu port ----
const setuFile = path.join(ROOT, 'setu', 'math.setu');
const r = spawnSync(process.execPath, [setuc, 'run', setuFile], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
if (r.status !== 0) {
  console.error('setuc run failed (exit ' + r.status + ')');
  console.error((r.stderr || '').split('\n').slice(0, 20).join('\n'));
  process.exit(1);
}
const got = r.stdout.trimEnd().split('\n').map((s) => s.trim());

if (got.length !== expected.length) {
  console.error(`line count differs: expected ${expected.length}, got ${got.length}`);
  process.exit(1);
}

const close = (x, y) => {
  if (x === y) return true;
  const nx = Number(x);
  const ny = Number(y);
  if (!Number.isFinite(nx) || !Number.isFinite(ny)) return false;
  return Math.abs(nx - ny) <= 1e-6 * Math.max(1, Math.abs(nx), Math.abs(ny));
};

let bad = 0;
for (let i = 0; i < expected.length; i++) {
  if (!close(got[i], expected[i])) {
    bad++;
    console.log(`  MISMATCH line ${i + 1}: setu=${got[i]}  ts=${expected[i]}`);
  }
}
if (bad === 0) {
  console.log(`ok — ${expected.length} values match src/math.ts`);
} else {
  console.log(`${bad} of ${expected.length} values differ`);
  process.exit(1);
}
