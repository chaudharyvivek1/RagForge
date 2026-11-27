/**
 * VectorStore: opens a data directory, routes a query to a few segment files,
 * scans only the routed cells, then fuses / reranks / hydrates.
 *
 * Two execution modes, same results:
 *   workers = 0  -> every segment lives in this process (simplest, fastest
 *                   per-query for small indexes)
 *   workers = N  -> segments are sharded across N worker threads; this process
 *                   keeps only docs + cell ids + centroids for routing
 */

import fsp from 'node:fs/promises';
import fs from 'node:fs';
import path from 'node:path';
import { minMax, mmrSelect, normalizeAt, normalizeVec, packBits, quantizeInt8, scoreRow, toFloat32 } from './math';
import { tokenize } from './lexical';
import { compareValues, keyValues, parseSort } from './sort';
import type { SortKey } from './sort';
import { readTombstones, rewriteSegmentDocs, writeIndexSidecar, writeTombstones } from './segment';
import { indexCandidates, parseIndex } from './metaindex';
import { cleanTempFiles, writeFileAtomicDurable } from './fsutil';
import type { LexIndex } from './lexical';
import { defaultNlist, loadSegment, nextSegmentId, writeSegment } from './segment';
import type { LoadedSegment } from './segment';
import { scanPlan } from './scan';
import type { PlanItem, ScanOpts } from './scan';
import { makeFilter, getField } from './filter';
import { WorkerPool } from './pool';
import type {
  Cand,
  CountResponse,
  DeleteOptions,
  DeleteResponse,
  DocRecord,
  Hit,
  UpdateOptions,
  UpdateResponse,
  Manifest,
  ManifestSegmentEntry,
  Metric,
  SearchOptions,
  SearchResponse,
  SegmentFile,
  Timings,
} from './types';

export interface StoreOptions {
  dir: string;
  /**
   * Take the cross-process writer lock at open and release it on close. The
   * server does this; readers and tests do not, so several stores can inspect
   * one directory.
   */
  writer?: boolean;
  /** worker threads to shard segments across; 0 or 1 = single process */
  workers?: number;
  /** load segments eagerly at open (default true) */
  preload?: boolean;
}

export interface UpsertOptions {
  binary?: boolean;
  nlist?: number;
  /**
   * Quantised sidecar for the new segment: 'int8' (default: 4x smaller, no
   * recall loss), 'binary' (32x smaller, much faster coarse scan, but its
   * recall depends on your embedding geometry — measure first), or false.
   */
  quantize?: boolean | 'binary' | 'int8';
  /** required only when the store is still empty */
  dim?: number;
  metric?: Metric;
}

export async function readManifest(dir: string): Promise<Manifest> {
  const p = path.join(dir, 'manifest.json');
  const raw = await fsp.readFile(p, 'utf8');
  const m = JSON.parse(raw) as Manifest;
  if (!Array.isArray(m.segments)) m.segments = [];
  return m;
}

/** per-directory write lock: concurrent upserts must not interleave the manifest */
const manifestLocks = new Map<string, Promise<void>>();
let manifestSeq = 0;

export async function writeManifest(dir: string, m: Manifest): Promise<void> {
  m.updatedAt = new Date().toISOString();
  const p = path.join(dir, 'manifest.json');
  const prev = manifestLocks.get(p) ?? Promise.resolve();
  const next = prev.then(async () => {
    // durable: fsync the data, rename, fsync the directory. A power cut between
    // those steps used to leave a correctly named, empty manifest.
    await writeFileAtomicDurable(p, JSON.stringify(m, null, 1));
    manifestSeq++;
  });
  manifestLocks.set(
    p,
    next.catch(() => undefined),
  );
  return next;
}

/** Reject vectors that would poison every later comparison. */
export function assertFinite(vec: ArrayLike<number>, what: string): void {
  for (let i = 0; i < vec.length; i++) {
    const v = vec[i];
    if (!Number.isFinite(v)) {
      throw new Error(`${what} contains a non-finite value at index ${i} (NaN or Infinity)`);
    }
  }
}

export function emptyManifest(dim: number, metric: Metric): Manifest {
  return { version: 1, dim, metric, updatedAt: new Date().toISOString(), segments: [] };
}

/**
 * Deterministic hashed bag-of-words embedder.
 *
 * This is a stand-in so text queries work out of the box. It is NOT a semantic
 * embedder: for production, pass `vector` from your real model (bge, e5,
 * text-embedding-3, whatever) and keep `text` only for the BM25 half.
 */
export function hashEmbed(text: string, dim: number): Float32Array {
  const v = new Float32Array(dim);
  const toks = tokenize(text);
  for (const t of toks) {
    let h = 2166136261;
    for (let i = 0; i < t.length; i++) {
      h ^= t.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    const idx = (h >>> 0) % dim;
    const sign = (h >>> 31) === 0 ? 1 : -1;
    v[idx] += sign;
  }
  normalizeAt(v, 0, dim);
  return v;
}

function topIndices(scores: Float64Array, k: number): number[] {
  const idx: number[] = new Array(scores.length);
  for (let i = 0; i < scores.length; i++) idx[i] = i;
  idx.sort((a, b) => scores[b] - scores[a]);
  return idx.slice(0, k);
}

/** docs + cell row lists, without the vectors (worker mode master) */
async function loadLight(
  dir: string,
  entry: ManifestSegmentEntry,
): Promise<{ docs: DocRecord[]; cells: Int32Array[] }> {
  const raw = await fsp.readFile(path.resolve(dir, entry.path), 'utf8');
  const file = JSON.parse(raw) as SegmentFile;
  const cells = (file.cells ?? []).map((c) => Int32Array.from(c.ids));
  return { docs: file.docs, cells };
}

export class VectorStore {
  readonly dir: string;
  manifest: Manifest;
  readonly workers: number;
  readonly openedAt = Date.now();
  loadMs: number;

  private readonly segs = new Map<string, LoadedSegment>();
  private readonly docsById = new Map<string, DocRecord[]>();
  private readonly cellsById = new Map<string, Int32Array[]>();
  /** tombstone masks, master side, valid in both single-process and worker mode */
  private readonly aliveById = new Map<string, Uint8Array>();
  private readonly deletedById = new Map<string, number>();
  /** doc id -> row, per segment, for lookup() */
  private readonly idMaps = new Map<string, Map<string, number>>();
  private readonly centroidCache = new Map<string, Float32Array>();
  private readonly lexIdx = new Map<string, LexIndex>();
  private pool: WorkerPool | null = null;
  private releaseLock: (() => Promise<void>) | null = null;
  /** true when at least one segment carries codes (int8 or 1-bit) */
  private quantized = false;
  /** true when at least one segment carries 1-bit codes */
  private binaryCodes = false;
  /** writes are serialised: id allocation, file write and manifest swap as one unit */
  private writeQueue: Promise<unknown> = Promise.resolve();

  private enqueueWrite<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.writeQueue.then(fn, fn);
    this.writeQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private constructor(dir: string, manifest: Manifest, workers: number, loadMs: number) {
    this.dir = dir;
    this.manifest = manifest;
    this.workers = workers;
    this.loadMs = loadMs;
  }

  static async open(opts: StoreOptions): Promise<VectorStore> {
    const dir = path.resolve(opts.dir);
    if (!fs.existsSync(path.join(dir, 'manifest.json'))) {
      throw new Error(`no manifest.json in ${dir} — run \`npm run demo\` or the ingest CLI first`);
    }
    const t0 = performance.now();
    // take the cross-process writer lock before reading anything we may rewrite
    let releaseLock: (() => Promise<void>) | null = null;
    if (opts.writer) {
      const { acquireWriterLock } = await import('./lock');
      releaseLock = await acquireWriterLock(dir);
    }
    const swept = await cleanTempFiles(path.join(dir, 'segments'));
    if (swept.length > 0) {
      console.log(`recovery: removed ${swept.length} temp file(s) left by an interrupted write`);
    }
    const manifest = await readManifest(dir);
    const workers = Math.max(0, opts.workers ?? 0);
    const usePool = workers > 1 && manifest.segments.length > 1;

    const store = new VectorStore(dir, manifest, workers, 0);

    if (usePool) {
      store.pool = await WorkerPool.create(dir, manifest.segments, workers);
      const light = await Promise.all(manifest.segments.map((e) => loadLight(dir, e)));
      manifest.segments.forEach((e, i) => {
        store.docsById.set(e.id, light[i].docs);
        store.cellsById.set(e.id, light[i].cells);
      });
    } else if (opts.preload !== false) {
      const loaded = await Promise.all(manifest.segments.map((e) => loadSegment(dir, e)));
      for (const seg of loaded) {
        store.segs.set(seg.id, seg);
        store.docsById.set(seg.id, seg.docs);
        store.cellsById.set(seg.id, seg.cells);
      }
    }

    // the master keeps its own view of tombstones: in worker mode `segs` is
    // empty, and count()/stats() still have to respect what was deleted
    for (const entry of manifest.segments) {
      const docs = store.docsById.get(entry.id);
      if (!docs) continue;
      const seg = store.segs.get(entry.id);
      const alive = seg?.alive ?? (await readTombstones(dir, entry.id, docs.length));
      if (!alive) continue;
      store.aliveById.set(entry.id, alive);
      let dead = 0;
      for (let i = 0; i < alive.length; i++) if (alive[i] === 0) dead++;
      store.deletedById.set(entry.id, dead);
    }

    store.loadMs = performance.now() - t0;
    store.releaseLock = releaseLock;
    store.quantized = manifest.segments.some((e) => e.quantized === true);
    store.binaryCodes = manifest.segments.some((e) => e.binary === true);
    return store;
  }

  /** centroids for routing, cached as one flat array per segment */
  private centroids(entry: ManifestSegmentEntry): Float32Array {
    const hit = this.centroidCache.get(entry.id);
    if (hit) return hit;
    const dim = entry.dim;
    const nlist = Math.max(1, entry.nlist || entry.centroids.length);
    const out = new Float32Array(nlist * dim);
    for (let c = 0; c < nlist; c++) {
      const src = entry.centroids[c];
      if (!src) continue;
      for (let d = 0; d < dim; d++) out[c * dim + d] = src[d];
      normalizeAt(out, c * dim, dim);
    }
    this.centroidCache.set(entry.id, out);
    return out;
  }

  private prepareQuery(opts: SearchOptions, dim: number, metric: Metric): Float32Array {
    let q: Float32Array;
    if (opts.vector) {
      if (opts.vector.length !== dim) {
        throw new Error(`query vector has ${opts.vector.length} dims, index has ${dim}`);
      }
      assertFinite(opts.vector, 'query vector');
      q = toFloat32(opts.vector);
    } else if (opts.text) {
      q = hashEmbed(opts.text, dim);
    } else {
      throw new Error('search needs `vector` or `text`');
    }
    if (metric === 'cosine') {
      let sum = 0;
      for (let i = 0; i < dim; i++) sum += q[i] * q[i];
      if (sum <= 1e-20) throw new Error('query vector is all zeros; cosine is undefined for it');
      normalizeAt(q, 0, dim);
    }
    return q;
  }

  /**
   * The router. Returns which segment files to open and which rows inside each
   * of them to score — this is the "jump to the next file" step.
   */
  private plan(opts: SearchOptions, q: Float32Array, dim: number): PlanItem[] {
    const segs = this.manifest.segments;
    if (segs.length === 0) return [];
    if (opts.exact) return segs.map((s) => ({ segId: s.id, rows: null }));

    const qr = normalizeVec(q); // centroids are unit length, so cosine routing works for every metric

    let chosen: ManifestSegmentEntry[];
    if (segs.length <= 8) {
      chosen = segs;
    } else {
      // Default: visit every segment and let the per-segment cells prune.
      // Skipping whole segments is only sound when segments are semantically
      // clustered (e.g. one segment per tenant/topic), so it is opt-in.
      const want =
        opts.topSegments && opts.topSegments > 0
          ? Math.min(opts.topSegments, segs.length)
          : segs.length;
      if (want >= segs.length) {
        chosen = segs;
      } else {
        const scores = new Float64Array(segs.length);
        for (let i = 0; i < segs.length; i++) {
          const c = this.centroids(segs[i]);
          const nlist = c.length / dim;
          let best = -Infinity;
          for (let k = 0; k < nlist; k++) {
            let s = 0;
            const off = k * dim;
            for (let d = 0; d < dim; d++) s += c[off + d] * qr[d];
            if (s > best) best = s;
          }
          scores[i] = best;
        }
        chosen = topIndices(scores, want).map((i) => segs[i]);
      }
    }

    const plan: PlanItem[] = [];
    for (const entry of chosen) {
      plan.push({ segId: entry.id, rows: this.rowsFor(entry, qr, opts) });
    }
    return plan;
  }

  /** rows of the top cells of one segment, or null to scan the whole segment */
  private rowsFor(entry: ManifestSegmentEntry, qr: Float32Array, opts: SearchOptions): Int32Array | null {
    const cells = this.cellsById.get(entry.id);
    const nlist = entry.nlist;
    if (!cells || nlist <= 1 || entry.count <= 256) return null;

    const topCells =
      opts.topCells && opts.topCells > 0
        ? Math.min(opts.topCells, nlist)
        : Math.max(2, Math.round(nlist * 0.1));
    if (topCells >= nlist) return null;

    const dim = entry.dim;
    const c = this.centroids(entry);
    const sims = new Float64Array(nlist);
    for (let k = 0; k < nlist; k++) {
      let s = 0;
      const off = k * dim;
      for (let d = 0; d < dim; d++) s += c[off + d] * qr[d];
      sims[k] = s;
    }
    const picked = topIndices(sims, topCells);

    let total = 0;
    for (const k of picked) total += cells[k] ? cells[k].length : 0;
    const rows = new Int32Array(total);
    let w = 0;
    for (const k of picked) {
      const ids = cells[k];
      if (!ids) continue;
      rows.set(ids, w);
      w += ids.length;
    }
    return rows;
  }

  async search(opts: SearchOptions): Promise<SearchResponse> {
    const t0 = performance.now();
    const k = Math.max(1, Math.floor(opts.k || 10));
    const offset = Math.max(0, Math.floor(opts.offset ?? 0));
    const metric = opts.metric ?? this.manifest.metric;
    const dim = this.manifest.dim;
    const q = this.prepareQuery(opts, dim, metric);
    const sortKeys: SortKey[] = parseSort(opts.sort);

    const qTokens = opts.text ? tokenize(opts.text) : null;
    const hybrid = Math.min(1, Math.max(0, opts.hybrid ?? 1));
    const useLex = hybrid < 1 && !!qTokens && qTokens.length > 0;
    const wantVec = (opts.mmr ?? 0) > 0 || opts.includeVectors === true;
    const oversample = wantVec || useLex ? 4 : 1;
    // keep enough candidates to fill offset+limit, so page 2 of a query matches
    // rows 6..10 of the same query asked for in one call
    const need = k + offset;
    const keep = Math.min(2000, Math.max(need, need * oversample));

    const plan = this.plan(opts, q, dim);
    const tRoute = performance.now();

    const quantizeMode = opts.quantize ?? 'auto';
    let qc: Int8Array | undefined;
    let qScale: number | undefined;
    let qb: Int32Array | undefined;
    if (quantizeMode !== 'off') {
      if (this.binaryCodes && quantizeMode !== 'int8') qb = packBits(q, dim);
      if (this.quantized && quantizeMode !== 'binary') {
        const quant = quantizeInt8(q);
        qc = quant.codes;
        qScale = quant.scale;
      }
    }
    // measured at 200k x 128: int8 needs ~32 candidates to recover full recall,
    // 1-bit codes need ~512. One default for both either wastes time (int8) or
    // loses recall (binary), so the default follows the codes on disk.
    const defaultRescore = this.binaryCodes ? 512 : 32;
    const requested = Math.floor(opts.rescore ?? defaultRescore);
    // Depth must not depend on the page size, or page 1 of a query returns
    // different rows than the first 7 of the same query asked in one call.
    // An explicit smaller value is honoured: it used to be silently raised to
    // 128, which made `rescore: 32` a lie in the benchmark table.
    const rescoreN = requested <= 0 ? 0 : Math.max(k + offset, requested);

    const scanOpts: ScanOpts = {
      q,
      metric,
      qTokens: useLex ? qTokens : null,
      keep,
      filterSpec: opts.filter,
      useLex,
      wantVec,
      qc,
      qScale,
      qb,
      quantize: quantizeMode,
      rescore: rescoreN,
      collect: sortKeys.length > 0 ? Math.max(1, Math.floor(opts.sortLimit ?? 20_000)) : 0,
    };

    let cands: Cand[];
    let scanned = 0;
    let rescored = 0;
    let touched = 0;
    let indexed = 0;
    let mode: 'float32' | 'int8' | 'binary' = 'float32';

    if (this.pool) {
      const res = await this.pool.scan({
        q,
        metric,
        qTokens: scanOpts.qTokens,
        keep,
        filterSpec: opts.filter,
        useLex,
        wantVec,
        qc,
        qScale,
        qb,
        quantize: quantizeMode,
        rescore: rescoreN,
        collect: scanOpts.collect,
        plan,
      });
      cands = res.cands;
      scanned = res.scanned;
      touched = res.touched;
      indexed = res.indexed;
      mode = res.mode;
    } else {
      const res = scanPlan(this.segs, this.lexIdx, plan, scanOpts);
      cands = res.cands;
      scanned = res.scanned;
      touched = res.touched;
      indexed = res.indexed;
      mode = res.mode;
    }
    const tScan = performance.now();

    // ---- sorted query: order by stored fields, then page ----
    if (sortKeys.length > 0) {
      const rows: { c: Cand; doc: DocRecord; v: unknown[] }[] = [];
      for (const c of cands) {
        const doc = this.docOf(c);
        if (doc) rows.push({ c, doc, v: keyValues(doc, sortKeys) });
      }
      rows.sort((a, b) => compareValues(a.v, b.v, sortKeys) || (a.doc.id < b.doc.id ? -1 : a.doc.id > b.doc.id ? 1 : 0));
      const page = rows.slice(offset, offset + k);
      const hits: Hit[] = page.map(({ c, doc }) => this.hitOf(c, doc, opts));
      const tEnd = performance.now();
      return {
        hits,
        timings: {
          route: round3(tRoute - t0),
          scan: round3(tScan - tRoute),
          rescore: 0,
          merge: round3(tEnd - tScan),
          total: round3(tEnd - t0),
          scanned,
          rescored: 0,
          mode,
          indexed,
          segmentsTouched: touched,
        },
        k,
        offset,
        truncated: rows.length >= scanOpts.collect,
      };
    }

    // ---- score-ranked query ----
    let tRescore = tScan;
    if (mode !== 'float32' && rescoreN > 0 && cands.length > 0) {
      const out = await this.rescoreCands(cands, q, metric, rescoreN);
      if (out.rescored > 0) {
        cands = out.cands;
        rescored = out.rescored;
      }
      tRescore = performance.now();
    }

    const hits = this.finalize(cands, opts, k, offset, useLex, hybrid);
    const tEnd = performance.now();

    return {
      hits,
      timings: {
        route: round3(tRoute - t0),
        scan: round3(tScan - tRoute),
        merge: round3(tEnd - tRescore),
        rescore: round3(tRescore - tScan),
        total: round3(tEnd - t0),
        scanned,
        rescored,
        mode,
        indexed,
        segmentsTouched: touched,
      },
      k,
      offset,
    };
  }

  /** Count rows matching a filter, without ranking anything. */
  async count(opts: { filter?: Record<string, unknown>; vector?: number[]; text?: string }): Promise<CountResponse> {
    const t0 = performance.now();
    const filter = makeFilter(opts.filter);
    let count = 0;
    let touched = 0;
    let indexed = 0;
    for (const entry of this.manifest.segments) {
      const docs = this.docsById.get(entry.id);
      if (!docs) continue;
      touched++;
      const seg = this.segs.get(entry.id);
      const alive = seg?.alive ?? this.aliveById.get(entry.id);
      // same jump as search: value -> rows instead of scanning the payload
      const jump = seg?.index && opts.filter ? indexCandidates(opts.filter, seg.index) : null;
      const rows = jump ?? null;
      indexed += jump ? jump.length : 0;
      const visit = (row: number): void => {
        if (alive && alive[row] === 0) return;
        if (filter && !filter(docs[row])) return;
        count++;
      };
      if (rows) for (let i = 0; i < rows.length; i++) visit(rows[i]);
      else for (let row = 0; row < docs.length; row++) visit(row);
    }
    const t = performance.now() - t0;
    return {
      count,
      timings: {
        route: 0,
        scan: round3(t),
        rescore: 0,
        merge: 0,
        total: round3(t),
        scanned: count,
        rescored: 0,
        mode: 'float32',
        indexed,
        segmentsTouched: touched,
      },
    };
  }

  /**
   * Mark rows deleted. Tombstones are a small `.del` file per segment, so this
   * never rewrites a segment and readers see the change immediately.
   */
  async delete(opts: DeleteOptions): Promise<DeleteResponse> {
    return this.enqueueWrite(() => this.deleteInner(opts));
  }

  private async deleteInner(opts: DeleteOptions): Promise<DeleteResponse> {
    const t0 = performance.now();
    const hasIds = Array.isArray(opts.ids) && opts.ids.length > 0;
    const filter = makeFilter(opts.filter);
    if (!hasIds && !filter) throw new Error('delete needs `ids` or a non-empty `filter`');

    const idSet = hasIds ? new Set(opts.ids as string[]) : null;
    let deleted = 0;
    let segments = 0;

    for (const entry of this.manifest.segments) {
      const docs = this.docsById.get(entry.id);
      if (!docs) continue;
      const seg = this.segs.get(entry.id);
      const alive = seg?.alive ?? new Uint8Array(docs.length).fill(1);
      const marks: number[] = [];
      for (let row = 0; row < docs.length; row++) {
        if (alive[row] === 0) continue;
        const doc = docs[row];
        const match = idSet ? idSet.has(doc.id) : filter !== null && filter(doc);
        if (!match) continue;
        alive[row] = 0;
        marks.push(row);
      }
      if (marks.length === 0) continue;
      await writeTombstones(this.dir, entry.id, alive);
      const prevDeleted = this.deletedById.get(entry.id) ?? 0;
      this.aliveById.set(entry.id, alive);
      this.deletedById.set(entry.id, prevDeleted + marks.length);
      if (seg) {
        seg.alive = alive;
        seg.deleted = prevDeleted + marks.length;
      } else {
        this.pool?.setTombstones(entry.id, alive);
      }
      deleted += marks.length;
      segments++;
    }

    return { deleted, segments, timingsMs: round3(performance.now() - t0) };
  }

  /** Update payload (and optionally text) of matching rows. Re-embed elsewhere. */
  async update(opts: UpdateOptions): Promise<UpdateResponse> {
    return this.enqueueWrite(() => this.updateInner(opts));
  }

  private async updateInner(opts: UpdateOptions): Promise<UpdateResponse> {
    const t0 = performance.now();
    const hasIds = Array.isArray(opts.ids) && opts.ids.length > 0;
    const filter = makeFilter(opts.filter);
    if (!hasIds && !filter) throw new Error('update needs `ids` or a non-empty `filter`');
    if (opts.meta === undefined && opts.text === undefined) {
      throw new Error('update needs `meta` and/or `text`');
    }

    const idSet = hasIds ? new Set(opts.ids as string[]) : null;
    let updated = 0;
    let segments = 0;

    for (const entry of this.manifest.segments) {
      const docs = this.docsById.get(entry.id);
      if (!docs) continue;
      const seg = this.segs.get(entry.id);
      const alive = seg?.alive ?? this.aliveById.get(entry.id);
      const changed = await rewriteSegmentDocs(this.dir, entry, (targets) => {
        let n = 0;
        for (let row = 0; row < targets.length; row++) {
          if (alive && alive[row] === 0) continue;
          const doc = targets[row];
          const match = idSet ? idSet.has(doc.id) : filter !== null && filter(doc);
          if (!match) continue;
          if (opts.meta !== undefined) {
            if (opts.replaceMeta) doc.meta = { ...opts.meta };
            else {
              const next: Record<string, unknown> = { ...(doc.meta ?? {}) };
              for (const [key, value] of Object.entries(opts.meta)) {
                if (value === null) delete next[key];
                else next[key] = value;
              }
              doc.meta = next;
            }
          }
          if (opts.text !== undefined) doc.text = opts.text;
          n++;
        }
        return n;
      });
      if (changed === 0) continue;
      // reload so in-memory docs, cells and the BM25 index match what is on disk
      const fresh = await loadSegment(this.dir, entry);
      const fields = await writeIndexSidecar(this.dir, entry.id, fresh.docs);
      if (fields) {
        entry.indexedFields = fields;
        fresh.index = parseIndex(
          await fsp.readFile(path.join(this.dir, 'segments', `${entry.id}.idx`), 'utf8'),
        );
      }
      this.idMaps.delete(entry.id);
      await writeManifest(this.dir, this.manifest);
      this.pool?.reloadSegment(this.dir, entry);
      if (fresh.alive) this.aliveById.set(entry.id, fresh.alive);
      this.segs.set(entry.id, fresh);
      this.docsById.set(entry.id, fresh.docs);
      this.cellsById.set(entry.id, fresh.cells);
      this.lexIdx.delete(entry.id);
      updated += changed;
      segments++;
    }

    return { updated, segments, timingsMs: round3(performance.now() - t0) };
  }

  async searchMany(list: SearchOptions[]): Promise<SearchResponse[]> {
    if (this.pool && list.length > 1) {
      return Promise.all(list.map((o) => this.search(o)));
    }
    // single process: run sequentially in small batches so one huge batch does
    // not starve the event loop for the whole duration
    const out: SearchResponse[] = [];
    for (let i = 0; i < list.length; i++) {
      out.push(await this.search(list[i]));
      if (i % 8 === 7) await new Promise<void>((r) => setImmediate(r));
    }
    return out;
  }

  private finalize(
    cands: Cand[],
    opts: SearchOptions,
    k: number,
    offset: number,
    useLex: boolean,
    hybrid: number,
  ): Hit[] {
    if (cands.length === 0) return [];

    const scored = cands.map((c) => ({ c, s: c.v }));

    if (useLex) {
      const vs = minMax(cands.map((c) => c.v));
      const ls = minMax(cands.map((c) => c.l));
      for (let i = 0; i < scored.length; i++) {
        scored[i].s = hybrid * vs[i] + (1 - hybrid) * ls[i];
      }
    }

    scored.sort((a, b) => b.s - a.s);

    let ordered = scored;
    const lambda = opts.mmr ?? 0;
    if (lambda > 0) {
      const pool = scored.slice(0, Math.min(scored.length, Math.max(k * 4, k)));
      const vecs = pool.filter((p) => p.c.vec);
      if (vecs.length === pool.length && pool.length > 0) {
        const picked = mmrSelect(
          pool.map((p) => ({ score: p.s, vector: p.c.vec as Float32Array })),
          k + offset,
          lambda,
        );
        ordered = picked.map((i) => pool[i]);
      }
    }

    const out: Hit[] = [];
    let seen = 0;
    for (const { c, s } of ordered) {
      if (opts.minScore !== undefined && s < opts.minScore) continue;
      const doc = this.docOf(c);
      if (!doc) continue;
      if (seen++ < offset) continue; // offset pagination after ranking
      out.push(this.hitOf(c, doc, opts, useLex, s));
      if (out.length >= k) break;
    }
    return out;
  }

  /** One hit, with optional field projection. */
  private hitOf(c: Cand, doc: DocRecord, opts: SearchOptions, useLex = false, score?: number): Hit {
    const hit: Hit = {
      id: c.id,
      score: round6(score ?? c.v),
      vectorScore: round6(c.v),
      segment: c.segment,
      doc: opts.select && opts.select.length > 0 ? projectDoc(doc, opts.select) : doc,
    };
    if (useLex) hit.lexicalScore = round6(c.l);
    if (opts.includeVectors && c.vec) hit.vector = Array.from(c.vec);
    return hit;
  }

  /**
   * Rescore the best `limit` candidates against the float32 copy and return
   * only those that were rescored. Dropping the rest matters: a binary coarse
   * score lives on a different scale (dim - 2*hamming) than a cosine score, so
   * leaving approximate candidates in the list would let them outrank exact
   * ones in the final sort.
   */
  private async rescoreCands(
    cands: Cand[],
    q: Float32Array,
    metric: Metric,
    limit: number,
  ): Promise<{ cands: Cand[]; rescored: number }> {
    const n = Math.min(limit, cands.length);
    if (n === 0) return { cands, rescored: 0 };
    cands.sort((a, b) => b.v - a.v);
    const target = cands.slice(0, n);
    const dim = this.manifest.dim;
    const ok = new Uint8Array(n);
    let rescored = 0;

    if (this.pool) {
      const scores = await this.pool.rescore(
        target.map((c) => ({ seg: c.segment, row: c.row })),
        q,
        metric,
      );
      for (let i = 0; i < n; i++) {
        const s = scores[i];
        if (typeof s === 'number' && Number.isFinite(s)) {
          target[i].v = s;
          ok[i] = 1;
          rescored++;
        }
      }
    } else {
      for (let i = 0; i < n; i++) {
        const seg = this.segs.get(target[i].segment);
        if (seg && seg.data) {
          target[i].v = scoreRow(seg.data, target[i].row * dim, q, dim, metric);
          ok[i] = 1;
          rescored++;
        }
      }
    }

    if (rescored === 0) return { cands, rescored: 0 };
    return { cands: target.filter((_, i) => ok[i] === 1), rescored };
  }

  private docOf(c: Cand): DocRecord | undefined {
    const docs = this.docsById.get(c.segment);
    if (!docs) return undefined;
    const byRow = docs[c.row];
    if (byRow && byRow.id === c.id) return byRow;
    return docs.find((d) => d.id === c.id);
  }

  /** append one immutable segment; the manifest is updated atomically */
  async upsert(docs: DocRecord[], vectors: Float32Array, opts: UpsertOptions = {}): Promise<ManifestSegmentEntry> {
    assertFinite(vectors, 'upsert vectors');
    return this.enqueueWrite(() => this.upsertInner(docs, vectors, opts));
  }

  private async upsertInner(
    docs: DocRecord[],
    vectors: Float32Array,
    opts: UpsertOptions,
  ): Promise<ManifestSegmentEntry> {
    if (docs.length === 0) throw new Error('upsert needs at least one doc');
    if (this.manifest.segments.length === 0) {
      if (!opts.dim) throw new Error('first upsert needs opts.dim');
      this.manifest.dim = opts.dim;
      this.manifest.metric = opts.metric ?? this.manifest.metric ?? 'cosine';
    }
    const dim = this.manifest.dim;
    if (vectors.length !== docs.length * dim) {
      throw new Error(`expected ${docs.length * dim} floats for ${docs.length} docs of dim ${dim}`);
    }
    for (const d of docs) {
      if (!d || typeof d.id !== 'string' || d.id.length === 0) {
        throw new Error('every doc needs a string id');
      }
    }

    const id = nextSegmentId(this.dir);
    const entry = await writeSegment({
      dir: this.dir,
      id,
      dim,
      metric: this.manifest.metric,
      docs,
      vectors,
      nlist: opts.nlist ?? defaultNlist(docs.length),
      binary: opts.binary ?? true,
      quantize: opts.quantize ?? 'int8',
    });

    this.manifest.segments.push(entry);
    await writeManifest(this.dir, this.manifest);
    this.centroidCache.delete(entry.id);
    if (entry.quantized) this.quantized = true;

    if (this.pool) {
      this.pool.addSegment(this.dir, entry);
      const light = await loadLight(this.dir, entry);
      this.docsById.set(entry.id, light.docs);
      this.cellsById.set(entry.id, light.cells);
    } else {
      const seg = await loadSegment(this.dir, entry);
      this.segs.set(seg.id, seg);
      this.docsById.set(seg.id, seg.docs);
      this.cellsById.set(seg.id, seg.cells);
    }
    return entry;
  }

  /**
   * Direct jump by document id: id -> segment -> row -> doc, with no vector work
   * and no scan. This is the payload-index equivalent of "jump into the file".
   */
  async lookup(ids: string[]): Promise<Hit[]> {
    const out: Hit[] = [];
    if (ids.length === 0) return out;
    if (this.idMaps.size === 0) {
      // lazy: build the master-side id map from the sidecars on first use
      for (const entry of this.manifest.segments) {
        const docs = this.docsById.get(entry.id);
        if (!docs) continue;
        const map = new Map<string, number>();
        const seg = this.segs.get(entry.id);
        if (seg?.index) {
          for (const [id, row] of seg.index.ids) map.set(id, row);
        } else {
          for (let row = 0; row < docs.length; row++) map.set(docs[row].id, row);
        }
        this.idMaps.set(entry.id, map);
      }
    }
    const aliveOf = (segId: string): Uint8Array | undefined =>
      this.segs.get(segId)?.alive ?? this.aliveById.get(segId);

    for (const id of ids) {
      let found = false;
      for (const entry of this.manifest.segments) {
        const map = this.idMaps.get(entry.id);
        const row = map?.get(id);
        if (row === undefined) continue;
        const alive = aliveOf(entry.id);
        if (alive && alive[row] === 0) continue;
        const doc = this.docsById.get(entry.id)?.[row];
        if (!doc) continue;
        out.push({
          id: doc.id,
          score: 0,
          segment: entry.id,
          doc,
        });
        found = true;
        break;
      }
      void found;
    }
    return out;
  }

  /** read-only preview of one segment file, for the /segment/:id endpoint */
  async peekSegment(id: string, offset = 0, limit = 20): Promise<{ entry: ManifestSegmentEntry; docs: DocRecord[] } | null> {
    const entry = this.manifest.segments.find((s) => s.id === id);
    if (!entry) return null;
    const docs = this.docsById.get(id) ?? (await loadLight(this.dir, entry)).docs;
    return { entry, docs: docs.slice(offset, offset + limit) };
  }

  stats(): Record<string, unknown> {
    let rows = 0;
    let bytes = 0;
    for (const e of this.manifest.segments) {
      rows += e.count;
      bytes += e.bytes ?? 0;
    }
    let deletedRows = 0;
    for (const e of this.manifest.segments) deletedRows += this.deletedById.get(e.id) ?? 0;
    const vecBytes = rows * this.manifest.dim * 4;
    const indexedSegments = this.manifest.segments.filter((e) => (e.indexedFields?.length ?? 0) > 0).length;
    const indexedFieldSet = new Set<string>();
    for (const e of this.manifest.segments) for (const f of e.indexedFields ?? []) indexedFieldSet.add(f);
    const quantizedSegments = this.manifest.segments.filter((e) => e.quantized).length;
    const binarySegments = this.manifest.segments.filter((e) => e.binary).length;
    const codeBytes = this.manifest.segments.reduce((a, e) => {
      if (e.binary) return a + e.count * Math.ceil(this.manifest.dim / 32) * 4;
      if (e.quantized) return a + e.count * this.manifest.dim;
      return a;
    }, 0);
    return {
      dir: this.dir,
      dim: this.manifest.dim,
      metric: this.manifest.metric,
      segments: this.manifest.segments.length,
      rows,
      liveRows: rows - deletedRows,
      deletedRows,
      vectorBytes: vecBytes,
      codeBytes,
      quantizedSegments,
      binarySegments,
      indexedSegments,
      indexedFields: [...indexedFieldSet].sort(),
      segmentBytes: bytes,
      workers: this.pool ? this.pool.size : 1,
      workerRows: this.pool ? this.pool.rows : rows,
      loadMs: round3(this.loadMs),
      uptimeMs: Date.now() - this.openedAt,
      perSegment: this.manifest.segments.map((e) => ({
        id: e.id,
        rows: e.count,
        nlist: e.nlist,
        bytes: e.bytes ?? 0,
      })),
    };
  }

  async close(): Promise<void> {
    if (this.pool) await this.pool.close();
    this.pool = null;
    if (this.releaseLock) {
      await this.releaseLock();
      this.releaseLock = null;
    }
  }
}

/** Keep only the requested doc fields; "meta.lang" projects one meta key. */
export function projectDoc(doc: DocRecord, select: string[]): DocRecord {
  const out: DocRecord = { id: doc.id };
  for (const field of select) {
    if (field === 'id') continue;
    if (field === 'text') {
      if (doc.text !== undefined) out.text = doc.text;
      continue;
    }
    if (field === 'meta') {
      if (doc.meta) out.meta = doc.meta;
      continue;
    }
    const key = field.startsWith('meta.') ? field.slice(5) : field;
    const value = doc.meta ? getField(doc, `meta.${key}`) : undefined;
    if (value === undefined) continue;
    out.meta = out.meta ?? {};
    if (key.includes('.')) {
      let cur = out.meta as Record<string, unknown>;
      const parts = key.split('.');
      for (let i = 0; i < parts.length - 1; i++) {
        const next = (cur[parts[i]] as Record<string, unknown>) ?? {};
        cur[parts[i]] = next;
        cur = next;
      }
      cur[parts[parts.length - 1]] = value;
    } else {
      (out.meta as Record<string, unknown>)[key] = value;
    }
  }
  return out;
}

function round3(v: number): number {
  return Math.round(v * 1000) / 1000;
}

function round6(v: number): number {
  return Math.round(v * 1e6) / 1e6;
}
