/**
 * Hot-path numerics. Everything here is typed-array + manual unrolling, because
 * this is what runs a few million times per query batch.
 */

import type { Metric } from './types';

/** dot product of two equal-length rows living at offsets in flat arrays */
export function dotOff(a: Float32Array, ao: number, b: Float32Array, bo: number, dim: number): number {
  let s = 0;
  let i = 0;
  for (; i + 7 < dim; i += 8) {
    s +=
      a[ao + i] * b[bo + i] +
      a[ao + i + 1] * b[bo + i + 1] +
      a[ao + i + 2] * b[bo + i + 2] +
      a[ao + i + 3] * b[bo + i + 3] +
      a[ao + i + 4] * b[bo + i + 4] +
      a[ao + i + 5] * b[bo + i + 5] +
      a[ao + i + 6] * b[bo + i + 6] +
      a[ao + i + 7] * b[bo + i + 7];
  }
  for (; i < dim; i++) s += a[ao + i] * b[bo + i];
  return s;
}

/** squared euclidean distance between row `ao` and a dense query vector */
export function l2SqOff(a: Float32Array, ao: number, q: Float32Array, dim: number): number {
  let s = 0;
  let i = 0;
  for (; i + 3 < dim; i += 4) {
    const d0 = a[ao + i] - q[i];
    const d1 = a[ao + i + 1] - q[i + 1];
    const d2 = a[ao + i + 2] - q[i + 2];
    const d3 = a[ao + i + 3] - q[i + 3];
    s += d0 * d0 + d1 * d1 + d2 * d2 + d3 * d3;
  }
  for (; i < dim; i++) {
    const d = a[ao + i] - q[i];
    s += d * d;
  }
  return s;
}

/** In-place L2 normalisation of one row. No-op for a zero vector. */
export function normalizeAt(data: Float32Array, off: number, dim: number): void {
  let s = 0;
  for (let i = 0; i < dim; i++) s += data[off + i] * data[off + i];
  if (s <= 1e-20) return;
  const inv = 1 / Math.sqrt(s);
  for (let i = 0; i < dim; i++) data[off + i] *= inv;
}

export function normalizeVec(v: ArrayLike<number>): Float32Array {
  const out = Float32Array.from(v as ArrayLike<number>);
  normalizeAt(out, 0, out.length);
  return out;
}

export function toFloat32(v: ArrayLike<number>): Float32Array {
  const out = new Float32Array(v.length);
  for (let i = 0; i < v.length; i++) out[i] = v[i];
  return out;
}

/** Score one stored row against a prepared query. Higher is always better. */
export function scoreRow(
  data: Float32Array,
  off: number,
  q: Float32Array,
  dim: number,
  metric: Metric,
): number {
  if (metric === 'euclidean') return -l2SqOff(data, off, q, dim);
  return dotOff(data, off, q, 0, dim);
}

/**
 * Bounded min-heap holding the best `k` scores seen so far.
 * O(log k) per push, zero allocation per push.
 */
export class TopK {
  readonly k: number;
  private readonly sc: Float64Array;
  private readonly ids: Int32Array;
  private n = 0;

  constructor(k: number) {
    this.k = Math.max(0, k);
    this.sc = new Float64Array(this.k);
    this.ids = new Int32Array(this.k);
  }

  get size(): number {
    return this.n;
  }

  /** worst score currently kept (the heap root) */
  get worst(): number {
    return this.n < this.k ? -Infinity : this.sc[0];
  }

  push(score: number, id: number): void {
    if (this.k === 0) return;
    if (this.n < this.k) {
      let i = this.n++;
      this.sc[i] = score;
      this.ids[i] = id;
      while (i > 0) {
        const p = (i - 1) >> 1;
        if (this.sc[p] <= this.sc[i]) break;
        this.swap(p, i);
        i = p;
      }
      return;
    }
    if (score <= this.sc[0]) return;
    this.sc[0] = score;
    this.ids[0] = id;
    let i = 0;
    for (;;) {
      const l = 2 * i + 1;
      const r = l + 1;
      let m = i;
      if (l < this.n && this.sc[l] < this.sc[m]) m = l;
      if (r < this.n && this.sc[r] < this.sc[m]) m = r;
      if (m === i) break;
      this.swap(m, i);
      i = m;
    }
  }

  /** entries sorted best-first */
  results(): { score: number; id: number }[] {
    const out: { score: number; id: number }[] = new Array(this.n);
    for (let i = 0; i < this.n; i++) out[i] = { score: this.sc[i], id: this.ids[i] };
    out.sort((a, b) => b.score - a.score);
    return out;
  }

  private swap(a: number, b: number): void {
    const s = this.sc[a];
    this.sc[a] = this.sc[b];
    this.sc[b] = s;
    const t = this.ids[a];
    this.ids[a] = this.ids[b];
    this.ids[b] = t;
  }
}

/** Scale a score list into [0,1] so two different scorers can be added. */
export function minMax(scores: number[]): number[] {
  let lo = Infinity;
  let hi = -Infinity;
  for (const s of scores) {
    if (s < lo) lo = s;
    if (s > hi) hi = s;
  }
  const span = hi - lo;
  if (!(span > 1e-12)) return scores.map(() => 0);
  return scores.map((s) => (s - lo) / span);
}

/**
 * Maximal Marginal Relevance: reorder candidates so results are both relevant
 * and not near-duplicates of each other. `lambda` 1 = pure relevance.
 */
export function mmrSelect(
  cands: { score: number; vector: Float32Array }[],
  k: number,
  lambda: number,
): number[] {
  const n = cands.length;
  const chosen: number[] = [];
  const taken = new Uint8Array(n);
  const maxSim = new Float32Array(n); // similarity to the closest chosen item

  while (chosen.length < Math.min(k, n)) {
    let best = -1;
    let bestVal = -Infinity;
    for (let i = 0; i < n; i++) {
      if (taken[i]) continue;
      const val = lambda * cands[i].score - (1 - lambda) * maxSim[i];
      if (val > bestVal) {
        bestVal = val;
        best = i;
      }
    }
    if (best < 0) break;
    taken[best] = 1;
    chosen.push(best);
    const bv = cands[best].vector;
    for (let i = 0; i < n; i++) {
      if (taken[i]) continue;
      const sim = dotOff(cands[i].vector, 0, bv, 0, bv.length);
      if (sim > maxSim[i]) maxSim[i] = sim;
    }
  }
  return chosen;
}

/** Deterministic PRNG, so generated demo data and k-means are reproducible. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Box-Muller standard normal, from a uniform generator. */
export function gaussian(rnd: () => number): number {
  let u = 0;
  let v = 0;
  while (u === 0) u = rnd();
  while (v === 0) v = rnd();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

/**
 * Integer dot product over int8 codes. The scan reads 1 byte per value instead
 * of 4, which is the whole point of quantisation: at 128 dims a row costs 128
 * bytes instead of 512, so the same memory bandwidth covers 4x the rows.
 *
 * Caller multiplies the result by (segmentScale * queryScale) to get the
 * approximate cosine/dot score.
 */
export function intDotOff(a: Int8Array, ao: number, b: Int8Array, dim: number): number {
  let s = 0;
  let i = 0;
  for (; i + 7 < dim; i += 8) {
    s +=
      a[ao + i] * b[i] +
      a[ao + i + 1] * b[i + 1] +
      a[ao + i + 2] * b[i + 2] +
      a[ao + i + 3] * b[i + 3] +
      a[ao + i + 4] * b[i + 4] +
      a[ao + i + 5] * b[i + 5] +
      a[ao + i + 6] * b[i + 6] +
      a[ao + i + 7] * b[i + 7];
  }
  for (; i < dim; i++) s += a[ao + i] * b[i];
  return s;
}

/** Quantise a vector to int8 with its own scale, so a query never clips against
 *  a segment's range. Returns the codes and the scale they were built with. */
export function quantizeInt8(v: ArrayLike<number>): { codes: Int8Array; scale: number } {
  let maxAbs = 0;
  for (let i = 0; i < v.length; i++) {
    const a = Math.abs(v[i]);
    if (a > maxAbs) maxAbs = a;
  }
  const scale = maxAbs > 0 ? maxAbs / 127 : 1;
  const codes = new Int8Array(v.length);
  const inv = 1 / scale;
  for (let i = 0; i < v.length; i++) {
    let c = Math.round(v[i] * inv);
    if (c > 127) c = 127;
    else if (c < -127) c = -127;
    codes[i] = c;
  }
  return { codes, scale };
}

/** Population count of a 32-bit pattern. Works for negative ints (all bits set). */
export function popcount32(x: number): number {
  x = x - ((x >>> 1) & 0x55555555);
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
  x = (x + (x >>> 4)) & 0x0f0f0f0f;
  return (Math.imul(x, 0x01010101) >>> 24) & 0xff;
}

/** int32 words needed to pack `dim` bits */
export function wordsFor(dim: number): number {
  return (dim + 31) >>> 5;
}

/**
 * Pack a vector into sign bits: 1 where the value is >= 0. One bit per
 * dimension means a 768-dim row costs 96 bytes instead of 3 072, and the dot
 * product becomes a Hamming distance (4 loads + 4 popcounts per 128 dims
 * instead of 128 multiplies).
 */
export function packBits(v: ArrayLike<number>, dim: number, out?: Int32Array): Int32Array {
  const n4 = wordsFor(dim);
  const bits = out ?? new Int32Array(n4);
  bits.fill(0);
  for (let d = 0; d < dim; d++) {
    if (v[d] >= 0) bits[d >>> 5] |= 1 << (d & 31);
  }
  return bits;
}

/** Hamming distance between the packed row at `ao` and a packed query. */
export function hammingOff(a: Int32Array, ao: number, b: Int32Array, n4: number): number {
  let s = 0;
  for (let i = 0; i < n4; i++) s += popcount32(a[ao + i] ^ b[i]);
  return s;
}
