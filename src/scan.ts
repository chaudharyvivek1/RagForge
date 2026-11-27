/**
 * The scan: given a prepared query and a plan of (segment -> row ids), score
 * rows and keep the best `keep` per segment. Shared by the in-process store and
 * by worker threads, so both paths return identical candidates.
 *
 * Three scoring paths, picked per segment (best available wins):
 *
 *   float32   exact dot product, 4 bytes per value
 *   int8      integer dot product, 1 byte per value (4x less memory traffic)
 *   binary    Hamming distance over sign bits, 1 bit per value (32x less);
 *             4 loads + 4 popcounts per 128 dims instead of 128 multiplies
 *
 * The quantised paths keep a wider candidate pool (`keep * rescore`) and rescore
 * it exactly against the float32 copy, so quantisation error never reaches the
 * final ranking.
 */

import { bm25Scores, buildLexIndex, tokenize } from './lexical';
import { makeFilter } from './filter';
import { hammingOff, intDotOff, scoreRow, TopK } from './math';
import { rowVector } from './segment';
import { indexCandidates } from './metaindex';
import type { LexIndex } from './lexical';
import type { Cand, DocRecord, Metric } from './types';
import type { LoadedSegment } from './segment';

export interface PlanItem {
  segId: string;
  /** rows to score; null = every row of the segment */
  rows: Int32Array | null;
}

export type ScanMode = 'float32' | 'int8' | 'binary';

export interface ScanOpts {
  q: Float32Array;
  metric: Metric;
  qTokens: string[] | null;
  keep: number;
  filterSpec?: Record<string, unknown>;
  /** compute BM25 alongside the vector score */
  useLex: boolean;
  /** copy candidate vectors into the result (needed for MMR / includeVectors) */
  wantVec: boolean;
  /** query quantised to int8 */
  qc?: Int8Array;
  /** scale `qc` was built with */
  qScale?: number;
  /** query packed to sign bits */
  qb?: Int32Array;
  /** which code path to prefer */
  quantize: 'auto' | 'binary' | 'int8' | 'off';
  /** extra candidates per segment kept for the global rescoring pass */
  rescore: number;
  /** collect every matching row (sorted queries) instead of keeping a top-k */
  collect: number;
}

export interface ScanResult {
  cands: Cand[];
  scanned: number;
  rescored: number;
  touched: number;
  mode: ScanMode;
  /** rows reached through the metadata index instead of a scan */
  indexed: number;
}

const MAX_RESCORE_POOL = 4_000;

export function scanOne(
  seg: LoadedSegment,
  lex: LexIndex | undefined,
  rows: Int32Array | null,
  opts: ScanOpts,
  out: Cand[],
  pred: ((d: DocRecord) => boolean) | null,
): { scanned: number; rescored: number; mode: ScanMode; indexed: number } {
  const { dim, count, docs, metric } = seg;
  // Metadata jump: an equality term the payload index can answer gives the exact
  // row list. Intersect it with the cells the vector router picked — the two are
  // independent filters on the same rows, so the intersection is never larger
  // than either, and the predicate then runs on far fewer rows.
  let indexed = 0;
  if (seg.index && opts.filterSpec) {
    const jump = indexCandidates(opts.filterSpec, seg.index);
    // Only jump when it plausibly shrinks the scan. The posting set alone can be
    // most of the segment (e.g. lang:en), and then building the intersection
    // costs more than the predicate it replaces. Estimate the intersection under
    // independence and skip the jump when it would not pay for itself.
    const cellCount = rows === null ? count : rows.length;
    const estimate = (jump ? jump.length : 0) * (cellCount / Math.max(1, count));
    if (jump && estimate < cellCount * 0.7) {
      indexed = jump.length;
      if (rows === null) {
        rows = jump;
      } else {
        // The cell plan is a concatenation of per-cell id lists, so it is not
        // globally sorted — a merge intersection silently dropped rows. Filter
        // by membership instead, using the smaller side as the lookup set.
        const small = jump.length <= rows.length ? jump : rows;
        const large = jump.length <= rows.length ? rows : jump;
        const set = new Set<number>();
        for (let i = 0; i < small.length; i++) set.add(small[i]);
        const out = new Int32Array(Math.min(small.length, large.length));
        let n = 0;
        for (let i = 0; i < large.length; i++) if (set.has(large[i])) out[n++] = large[i];
        rows = out.subarray(0, n);
      }
    }
  }
  const q = opts.q;
  const keep = opts.keep;
  const data = seg.data;
  const allow = opts.quantize !== 'off';

  const binary = allow && seg.bits !== undefined && opts.qb !== undefined && !!seg.bitsPerRow
    && (opts.quantize === 'auto' || opts.quantize === 'binary');
  const int8 = !binary && allow && seg.codes !== undefined && opts.qc !== undefined
    && seg.quantScale !== undefined
    && (opts.quantize === 'auto' || opts.quantize === 'int8');
  const mode: ScanMode = binary ? 'binary' : int8 ? 'int8' : 'float32';

  const bits = binary ? (seg.bits as Int32Array) : null;
  const n4 = seg.bitsPerRow ?? 0;
  const qBits = binary ? (opts.qb as Int32Array) : null;
  const codeArr = int8 ? (seg.codes as Int8Array) : null;
  const qCodes = int8 ? (opts.qc as Int8Array) : null;
  const scaleProd = int8 ? (seg.quantScale as number) * (opts.qScale ?? 1) : 1;

  // A quantised coarse pass keeps extra candidates: the store then rescoring
  // the best `rescore` of the merged list, so every segment must supply more
  // than its top `keep` or the merge has nothing to choose from.
  // float32: per-segment top-k is exact, so `keep` is enough. Quantised: the
  // coarse pool must be at least the rescore depth and independent of the page
  // size, so identical queries with different k stay consistent.
  const poolSize = mode === 'float32' ? keep : Math.max(keep, Math.max(0, opts.rescore));
  const coarse = new TopK(Math.min(MAX_RESCORE_POOL, poolSize));
  const collect = Math.max(0, opts.collect);
  const startLen = out.length;

  let lexScores: Float32Array | null = null;
  if (opts.useLex && lex && opts.qTokens && opts.qTokens.length > 0) {
    lexScores = bm25Scores(lex, opts.qTokens);
  }

  // ---- coarse pass over the routed rows ----
  const alive = seg.alive;
  let scanned = 0;
  const visit = (row: number): void => {
    if (alive && alive[row] === 0) return;
    if (pred && !pred(docs[row])) return;
    scanned++;
    let s: number;
    if (bits && qBits) s = dim - 2 * hammingOff(bits, row * n4, qBits, n4);
    else if (codeArr && qCodes) s = intDotOff(codeArr, row * dim, qCodes, dim) * scaleProd;
    else s = scoreRow(data as Float32Array, row * dim, q, dim, metric);
    if (collect > 0) {
      if (out.length - startLen < collect) {
        const doc = docs[row];
        out.push({ id: doc.id, row, segment: seg.id, v: s, l: 0, vec: undefined });
      }
      return;
    }
    if (keep > 0 && s > coarse.worst) coarse.push(s, row);
  };
  if (rows === null) {
    for (let row = 0; row < count; row++) visit(row);
  } else {
    for (let i = 0; i < rows.length; i++) visit(rows[i]);
  }

  const exactScore = (row: number): number => {
    if (data) return scoreRow(data, row * dim, q, dim, metric);
    if (codeArr && qCodes) return intDotOff(codeArr, row * dim, qCodes, dim) * scaleProd;
    return dim - 2 * hammingOff(bits as Int32Array, row * n4, qBits as Int32Array, n4);
  };

  const push = (row: number, score: number): void => {
    const doc = docs[row];
    out.push({
      id: doc.id,
      row,
      segment: seg.id,
      v: score,
      l: lexScores ? lexScores[row] : 0,
      vec: opts.wantVec ? rowVector(seg, row) : undefined,
    });
  };

  if (collect > 0) return { scanned, rescored: 0, mode, indexed };

  const emitted = new Set<number>();
  for (const { score, id: row } of coarse.results()) {
    emitted.add(row);
    push(row, score);
  }

  // ---- hybrid: the lexical list stands on its own ----
  // A row can match the query words without being in the vector top-k, and it
  // would never be seen otherwise. BM25 only touches posting lists, so this is
  // cheap, and the vector score for those few rows is computed exactly.
  if (lexScores) {
    const lexTop = new TopK(keep);
    for (let row = 0; row < count; row++) {
      if (alive && alive[row] === 0) continue;
      const s = lexScores[row];
      if (s > 0 && !emitted.has(row)) lexTop.push(s, row);
    }
    for (const { id: row } of lexTop.results()) {
      if (emitted.has(row)) continue;
      if (pred && !pred(docs[row])) continue;
      emitted.add(row);
      scanned++;
      push(row, exactScore(row));
    }
  }

  return { scanned, rescored: 0, mode, indexed };
}

export function scanPlan(
  segs: Map<string, LoadedSegment>,
  lex: Map<string, LexIndex>,
  plan: PlanItem[],
  opts: ScanOpts,
): ScanResult {
  const pred = makeFilter(opts.filterSpec);
  const cands: Cand[] = [];
  let scanned = 0;
  let rescored = 0;
  let touched = 0;
  let indexed = 0;
  let mode: ScanMode = 'float32';
  for (const item of plan) {
    const seg = segs.get(item.segId);
    if (!seg) continue;
    touched++;
    let idx = lex.get(item.segId);
    if (opts.useLex && !idx) {
      // lazy: only pay for the inverted index when a hybrid query asks for it
      idx = buildLexLazy(seg, lex);
    }
    const res = scanOne(seg, idx, item.rows, opts, cands, pred);
    scanned += res.scanned;
    rescored += res.rescored;
    indexed += res.indexed;
    if (res.mode !== 'float32') mode = res.mode;
  }
  return { cands, scanned, rescored, touched, mode, indexed };
}

export function buildLexLazy(seg: LoadedSegment, cache: Map<string, LexIndex>): LexIndex {
  const idx = buildLexIndex(seg.docs, tokenize);
  cache.set(seg.id, idx);
  return idx;
}
