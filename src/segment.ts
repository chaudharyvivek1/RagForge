/**
 * Segment = one immutable JSON file holding docs + vectors + its own coarse
 * quantiser (the "cells"). Reading a segment gives you everything needed to
 * search it, with no cross-file joins.
 *
 * Write path:  writeSegment()  ->  seg-XXXX.json (+ seg-XXXX.vec when binary)
 * Read path:   loadSegment()   ->  contiguous Float32Array + cells
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { dotOff, mulberry32, normalizeAt, packBits, toFloat32, wordsFor } from './math';
import { buildMetaIndex, parseIndex, serializeIndex } from './metaindex';
import { writeFileAtomicDurable, writeFileDurable } from './fsutil';
import type { IndexOptions, SegmentIndex } from './metaindex';
import type { DocRecord, ManifestSegmentEntry, Metric, SegmentCell, SegmentFile } from './types';

export interface LoadedSegment {
  entry: ManifestSegmentEntry;
  id: string;
  dim: number;
  count: number;
  metric: Metric;
  /** count * dim, row-major; normalised when metric === 'cosine'. Absent when
   *  the segment was written int8-only. */
  data?: Float32Array;
  /** count * dim int8 codes; absent when the segment is not quantised */
  codes?: Int8Array;
  /** count * bitsPerRow packed 1-bit codes */
  bits?: Int32Array;
  /** int32 words per row in `bits` */
  bitsPerRow?: number;
  /** the float value that code 127 stands for */
  quantScale?: number;
  docs: DocRecord[];
  /** nlist * dim */
  centroids: Float32Array;
  nlist: number;
  /** per cell: local row ids */
  cells: Int32Array[];
  /** inverted payload index (value -> rows, doc id -> row) */
  index?: SegmentIndex;
  /** 1 = alive, 0 = deleted; absent when nothing was ever deleted */
  alive?: Uint8Array;
  /** number of rows marked deleted */
  deleted: number;
  loadMs: number;
}

/** Tombstones live in their own small file, so deleting never rewrites a segment. */
export function tombstonePath(dir: string, id: string): string {
  return path.join(dir, 'segments', `${id}.del`);
}

export async function readTombstones(dir: string, id: string, count: number): Promise<Uint8Array | undefined> {
  const p = tombstonePath(dir, id);
  if (!fs.existsSync(p)) return undefined;
  const raw = await fsp.readFile(p, 'utf8');
  const parsed = JSON.parse(raw) as { rows?: number[] };
  const rows = parsed.rows ?? [];
  if (rows.length === 0) return undefined;
  const alive = new Uint8Array(count).fill(1);
  let deleted = 0;
  for (const row of rows) {
    if (row >= 0 && row < count && alive[row]) {
      alive[row] = 0;
      deleted++;
    }
  }
  return deleted > 0 ? alive : undefined;
}

export async function writeTombstones(dir: string, id: string, alive: Uint8Array): Promise<number> {
  const rows: number[] = [];
  for (let i = 0; i < alive.length; i++) if (alive[i] === 0) rows.push(i);
  const p = tombstonePath(dir, id);
  await writeFileAtomicDurable(p, JSON.stringify({ rows }));
  return rows.length;
}

/** Rebuild the payload index sidecar for an existing segment. */
export async function writeIndexSidecar(
  dir: string,
  id: string,
  docs: DocRecord[],
  opts: IndexOptions = {},
): Promise<string[] | undefined> {
  const idx = buildMetaIndex(docs, opts);
  const p = path.join(dir, 'segments', `${id}.idx`);
  if (idx.indexedFields.length === 0) {
    await fsp.rm(p, { force: true });
    return undefined;
  }
  await writeFileAtomicDurable(p, serializeIndex(idx));
  return idx.indexedFields;
}

/** Rewrite one segment's docs in place (payload update). Atomic, no .vec touch. */
export async function rewriteSegmentDocs(
  dir: string,
  entry: ManifestSegmentEntry,
  mutate: (docs: DocRecord[]) => number,
): Promise<number> {
  const abs = path.resolve(dir, entry.path);
  const raw = await fsp.readFile(abs, 'utf8');
  const file = JSON.parse(raw) as SegmentFile;
  const changed = mutate(file.docs);
  if (changed > 0) await writeFileAtomicDurable(abs, JSON.stringify(file));
  return changed;
}

/** Write a float with at most 6 decimals into JSON, to keep files small. */
function r6(v: number): number {
  return Math.round(v * 1e6) / 1e6;
}

function roundVec(v: ArrayLike<number>): number[] {
  const out: number[] = new Array(v.length);
  for (let i = 0; i < v.length; i++) out[i] = r6(v[i]);
  return out;
}

/**
 * k-means++ over a random sample, then one assignment pass over all rows.
 * Fitting on a sample keeps build time linear for large segments.
 */
export function buildIvf(
  data: Float32Array,
  count: number,
  dim: number,
  nlist: number,
  seed = 42,
  iters = 6,
  sampleCap = 4000,
): { centroids: Float32Array; assign: Int32Array } {
  const k = Math.max(1, Math.min(nlist, count));
  const rnd = mulberry32(seed);

  // sample of row indices to fit on
  const sampleSize = Math.min(count, sampleCap);
  const sample = new Int32Array(sampleSize);
  for (let i = 0; i < sampleSize; i++) sample[i] = i;
  if (sampleSize < count) {
    for (let i = 0; i < sampleSize; i++) {
      const j = i + Math.floor(rnd() * (sampleSize - i));
      const t = sample[i];
      sample[i] = sample[j];
      sample[j] = t;
    }
  }

  const centroids = new Float32Array(k * dim);
  const closest = new Float32Array(sampleSize).fill(Infinity);

  // k-means++ seeding
  centroids.set(data.subarray(sample[0] * dim, sample[0] * dim + dim), 0);
  for (let c = 1; c < k; c++) {
    const co = (c - 1) * dim;
    let total = 0;
    for (let s = 0; s < sampleSize; s++) {
      const row = sample[s] * dim;
      const sim = dotOff(data, row, centroids, co, dim);
      const d = 1 - sim;
      const d2 = d * d;
      if (d2 < closest[s]) closest[s] = d2;
      total += closest[s];
    }
    let pick = sampleSize - 1;
    if (total > 0) {
      let r = rnd() * total;
      for (let s = 0; s < sampleSize; s++) {
        r -= closest[s];
        if (r <= 0) {
          pick = s;
          break;
        }
      }
    }
    const src = sample[pick] * dim;
    centroids.set(data.subarray(src, src + dim), c * dim);
  }

  // Lloyd iterations on the sample
  const sums = new Float32Array(k * dim);
  const counts = new Int32Array(k);
  for (let it = 0; it < iters; it++) {
    sums.fill(0);
    counts.fill(0);
    for (let s = 0; s < sampleSize; s++) {
      const row = sample[s] * dim;
      let best = 0;
      let bestSim = -Infinity;
      for (let c = 0; c < k; c++) {
        const sim = dotOff(data, row, centroids, c * dim, dim);
        if (sim > bestSim) {
          bestSim = sim;
          best = c;
        }
      }
      const co = best * dim;
      for (let d = 0; d < dim; d++) sums[co + d] += data[row + d];
      counts[best]++;
    }
    for (let c = 0; c < k; c++) {
      if (counts[c] === 0) continue;
      const co = c * dim;
      const inv = 1 / counts[c];
      for (let d = 0; d < dim; d++) centroids[co + d] = sums[co + d] * inv;
      normalizeAt(centroids, co, dim);
    }
  }

  const assign = assignCells(data, count, dim, centroids, k);
  return { centroids, assign };
}

/** Nearest-centroid assignment for every row. */
export function assignCells(
  data: Float32Array,
  count: number,
  dim: number,
  centroids: Float32Array,
  nlist: number,
): Int32Array {
  const assign = new Int32Array(count);
  for (let i = 0; i < count; i++) {
    const row = i * dim;
    let best = 0;
    let bestSim = -Infinity;
    for (let c = 0; c < nlist; c++) {
      const sim = dotOff(data, row, centroids, c * dim, dim);
      if (sim > bestSim) {
        bestSim = sim;
        best = c;
      }
    }
    assign[i] = best;
  }
  return assign;
}

export interface WriteSegmentInput {
  dir: string;
  id: string;
  metric: Metric;
  dim: number;
  docs: DocRecord[];
  /** count * dim, row-major */
  vectors: Float32Array;
  /** cells per segment; default ~sqrt(count) capped at 256 */
  nlist?: number;
  /** payload fields to index; omit to auto-detect. `false` skips the index */
  indexFields?: string[] | false;
  /** put the vectors in a float32 sidecar instead of inline JSON */
  binary?: boolean;
  /**
   * Quantised sidecar for the coarse scan:
   *   'binary'  1 bit per dim (`.b1`), 32x smaller, Hamming distance. Fastest.
   *   'int8'    1 byte per dim (`.i8`), 4x smaller. Memory win, same speed.
   *   false     no sidecar
   * Either way the top candidates are rescored against the float32 copy.
   */
  quantize?: boolean | 'binary' | 'int8';
}

export function defaultNlist(count: number): number {
  return Math.max(4, Math.min(256, Math.round(Math.sqrt(count))));
}

/** Persist one segment and return the manifest entry that routes to it. */
export async function writeSegment(input: WriteSegmentInput): Promise<ManifestSegmentEntry> {
  const { dir, id, metric, dim, docs } = input;
  const count = docs.length;
  if (count === 0) throw new Error(`segment ${id}: no docs`);
  if (input.vectors.length !== count * dim) {
    throw new Error(`segment ${id}: expected ${count * dim} floats, got ${input.vectors.length}`);
  }

  // normalise once at write time, so reads are a bare dot product
  const stored = new Float32Array(count * dim);
  stored.set(input.vectors);
  if (metric === 'cosine') {
    for (let i = 0; i < count; i++) normalizeAt(stored, i * dim, dim);
  }

  const nlist = input.nlist ?? defaultNlist(count);
  const { centroids, assign } = buildIvf(stored, count, dim, nlist);

  const buckets: number[][] = new Array(nlist);
  for (let c = 0; c < nlist; c++) buckets[c] = [];
  for (let i = 0; i < count; i++) buckets[assign[i]].push(i);

  const cells: SegmentCell[] = new Array(nlist);
  for (let c = 0; c < nlist; c++) {
    cells[c] = {
      c: roundVec(centroids.subarray(c * dim, c * dim + dim)),
      ids: buckets[c],
    };
  }

  const segDir = path.join(dir, 'segments');
  await fsp.mkdir(segDir, { recursive: true });
  const relPath = path.join('segments', `${id}.json`);
  const absPath = path.join(dir, relPath);

  const file: SegmentFile = {
    id,
    version: 1,
    dim,
    metric,
    count,
    createdAt: new Date().toISOString(),
    normalized: metric === 'cosine',
    cells,
    docs,
  };

  let bytes = 0;
  let codes: Int8Array | undefined;
  let quantScale: number | undefined;
  let bits: Int32Array | undefined;
  const quant = input.quantize === true ? 'binary' : input.quantize;

  if (quant === 'binary') {
    const n4 = wordsFor(dim);
    bits = new Int32Array(count * n4);
    for (let i = 0; i < count; i++) packBits(stored.subarray(i * dim, i * dim + dim), dim, bits.subarray(i * n4, i * n4 + n4));
    const bitBuf = Buffer.from(bits.buffer, bits.byteOffset, bits.byteLength);
    await writeFileDurable(path.join(segDir, `${id}.b1`), bitBuf);
    file.bitsFile = `${id}.b1`;
    file.bitsPerRow = n4;
    bytes += bitBuf.byteLength;
  }

  if (quant === 'int8') {
    let maxAbs = 0;
    for (let i = 0; i < stored.length; i++) {
      const a = Math.abs(stored[i]);
      if (a > maxAbs) maxAbs = a;
    }
    quantScale = maxAbs > 0 ? maxAbs / 127 : 1;
    codes = new Int8Array(stored.length);
    const inv = 1 / quantScale;
    for (let i = 0; i < stored.length; i++) {
      let c = Math.round(stored[i] * inv);
      if (c > 127) c = 127;
      else if (c < -127) c = -127;
      codes[i] = c;
    }
    const codeBuf = Buffer.from(codes.buffer, codes.byteOffset, codes.byteLength);
    await writeFileDurable(path.join(segDir, `${id}.i8`), codeBuf);
    file.codesFile = `${id}.i8`;
    file.quantScale = quantScale;
    bytes += codeBuf.byteLength;
  }

  if (input.binary) {
    const vecName = `${id}.vec`;
    const buf = Buffer.from(stored.buffer, stored.byteOffset, stored.byteLength);
    await writeFileDurable(path.join(segDir, vecName), buf);
    file.vectorsFile = vecName;
    bytes += buf.byteLength;
  } else {
    const vectors: number[][] = new Array(count);
    for (let i = 0; i < count; i++) {
      vectors[i] = roundVec(stored.subarray(i * dim, i * dim + dim));
    }
    file.vectors = vectors;
  }

  let indexedFields: string[] | undefined;
  if (input.indexFields !== false) {
    const idx = buildMetaIndex(docs, { fields: input.indexFields });
    if (idx.indexedFields.length > 0) {
      const idxText = serializeIndex(idx);
      await writeFileDurable(path.join(segDir, `${id}.idx`), idxText);
      file.indexFile = `${id}.idx`;
      indexedFields = idx.indexedFields;
      bytes += Buffer.byteLength(idxText);
    }
  }

  const text = JSON.stringify(file);
  // atomic + durable: a reader never sees a partial segment, and a power cut
  // cannot leave the JSON renamed but empty
  await writeFileAtomicDurable(absPath, text);
  bytes += Buffer.byteLength(text);

  const entry: ManifestSegmentEntry = {
    id,
    path: relPath,
    count,
    dim,
    metric,
    nlist,
    centroids: cells.map((c) => c.c),
    bytes,
    createdAt: file.createdAt,
    quantized: !!codes || !!bits,
    quantScale,
    binary: !!bits,
    indexedFields,
  };
  return entry;
}

/**
 * Load a segment into RAM: one contiguous Float32Array (or int8 codes) plus the
 * per-cell row lists. Both vector forms are read when both files exist, so a
 * quantised segment can rescore candidates exactly.
 */
export async function loadSegment(dir: string, entry: ManifestSegmentEntry): Promise<LoadedSegment> {
  const t0 = performance.now();
  const abs = path.resolve(dir, entry.path);
  const segDir = path.dirname(abs);
  const raw = await fsp.readFile(abs, 'utf8');
  const file = JSON.parse(raw) as SegmentFile;

  const dim = file.dim || entry.dim;
  const count = file.docs.length;
  const metric = file.metric ?? entry.metric;

  let data: Float32Array | undefined;
  if (file.vectorsFile) {
    const buf = await fsp.readFile(path.resolve(segDir, file.vectorsFile));
    const copy = new Uint8Array(buf.byteLength);
    copy.set(buf);
    data = new Float32Array(copy.buffer, 0, count * dim);
  } else if (file.vectors) {
    const vecs = file.vectors;
    if (vecs.length !== count) {
      throw new Error(`segment ${entry.id}: ${vecs.length} vectors for ${count} docs`);
    }
    data = new Float32Array(count * dim);
    for (let i = 0; i < count; i++) {
      const v = vecs[i];
      if (v.length !== dim) throw new Error(`segment ${entry.id}: row ${i} has ${v.length} dims, want ${dim}`);
      const off = i * dim;
      for (let d = 0; d < dim; d++) data[off + d] = v[d];
    }
  }

  let bits: Int32Array | undefined;
  let bitsPerRow: number | undefined;
  if (file.bitsFile) {
    const buf = await fsp.readFile(path.resolve(segDir, file.bitsFile));
    const copy = new Uint8Array(buf.byteLength);
    copy.set(buf);
    bitsPerRow = file.bitsPerRow ?? wordsFor(dim);
    bits = new Int32Array(copy.buffer, 0, count * bitsPerRow);
  }

  let index: SegmentIndex | undefined;
  if (file.indexFile) {
    index = parseIndex(await fsp.readFile(path.resolve(segDir, file.indexFile), 'utf8'));
  }

  let codes: Int8Array | undefined;
  if (file.codesFile) {
    const buf = await fsp.readFile(path.resolve(segDir, file.codesFile));
    const copy = new Uint8Array(buf.byteLength);
    copy.set(buf);
    codes = new Int8Array(copy.buffer, 0, count * dim);
  }

  if (!data && !codes && !bits) {
    throw new Error(`segment ${entry.id}: no vectors and no codes`);
  }
  if (data && metric === 'cosine' && !file.normalized) {
    for (let i = 0; i < count; i++) normalizeAt(data, i * dim, dim);
  }

  const nlist = entry.nlist || (file.cells ? file.cells.length : 1);
  const centroids = new Float32Array(nlist * dim);
  const cells: Int32Array[] = new Array(nlist);

  if (file.cells && file.cells.length === nlist) {
    for (let c = 0; c < nlist; c++) {
      const cell = file.cells[c];
      const off = c * dim;
      for (let d = 0; d < dim; d++) centroids[off + d] = cell.c[d] ?? 0;
      if (metric === 'cosine') normalizeAt(centroids, off, dim);
      cells[c] = Int32Array.from(cell.ids);
    }
  } else {
    // hand-written segment with no cells: build them now (needs float rows)
    const rows =
      data ??
      (codes
        ? dequantizeAll(codes, count, dim, file.quantScale ?? 1)
        : dequantizeBits(bits as Int32Array, count, dim, bitsPerRow as number));
    const cvec = new Float32Array(nlist * dim);
    for (let c = 0; c < nlist; c++) {
      const src = entry.centroids?.[c];
      if (src) for (let d = 0; d < dim; d++) cvec[c * dim + d] = src[d];
      normalizeAt(cvec, c * dim, dim);
    }
    centroids.set(cvec);
    const assign = assignCells(rows, count, dim, centroids, nlist);
    const buckets: number[][] = new Array(nlist);
    for (let c = 0; c < nlist; c++) buckets[c] = [];
    for (let i = 0; i < count; i++) buckets[assign[i]].push(i);
    for (let c = 0; c < nlist; c++) cells[c] = Int32Array.from(buckets[c]);
  }

  const alive = await readTombstones(dir, entry.id, count);
  let deleted = 0;
  if (alive) for (let i = 0; i < alive.length; i++) if (alive[i] === 0) deleted++;

  return {
    entry,
    id: entry.id,
    dim,
    count,
    metric,
    data,
    codes,
    quantScale: file.quantScale,
    bits,
    bitsPerRow,
    docs: file.docs,
    centroids,
    nlist,
    cells,
    index,
    alive,
    deleted,
    loadMs: performance.now() - t0,
  };
}

/** Expand int8 codes back to float32 rows (only used on the rare no-cells path). */
export function dequantizeAll(codes: Int8Array, count: number, dim: number, scale: number): Float32Array {
  const out = new Float32Array(count * dim);
  for (let i = 0; i < out.length; i++) out[i] = codes[i] * scale;
  return out;
}

/** Expand 1-bit codes back to +1/-1 float rows (no-cells path only). */
export function dequantizeBits(bits: Int32Array, count: number, dim: number, n4: number): Float32Array {
  const out = new Float32Array(count * dim);
  for (let i = 0; i < count; i++) {
    for (let d = 0; d < dim; d++) {
      const bit = (bits[i * n4 + (d >>> 5)] >>> (d & 31)) & 1;
      out[i * dim + d] = bit ? 1 : -1;
    }
  }
  return out;
}

/** One row of a segment as float32, from the exact copy or dequantised. */
export function rowVector(seg: LoadedSegment, row: number): Float32Array {
  const dim = seg.dim;
  const off = row * dim;
  if (seg.data) return seg.data.slice(off, off + dim);
  const out = new Float32Array(dim);
  const codes = seg.codes;
  const bits = seg.bits;
  if (codes) {
    const scale = seg.quantScale ?? 1;
    for (let d = 0; d < dim; d++) out[d] = codes[off + d] * scale;
  } else if (bits && seg.bitsPerRow) {
    const base = row * seg.bitsPerRow;
    for (let d = 0; d < dim; d++) out[d] = ((bits[base + (d >>> 5)] >>> (d & 31)) & 1) ? 1 : -1;
  }
  return out;
}

export function segmentExists(dir: string, id: string): boolean {
  return fs.existsSync(path.join(dir, 'segments', `${id}.json`));
}

export function nextSegmentId(dir: string): string {
  const segDir = path.join(dir, 'segments');
  let max = -1;
  if (fs.existsSync(segDir)) {
    for (const f of fs.readdirSync(segDir)) {
      const m = /^seg-(\d+)\.json$/.exec(f);
      if (m) max = Math.max(max, Number(m[1]));
    }
  }
  return `seg-${String(max + 1).padStart(4, '0')}`;
}
