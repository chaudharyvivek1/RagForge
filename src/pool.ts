/**
 * Worker pool: shards segments across N threads, fans one query out to the
 * threads that own the routed segments, then merges. Threads are real OS
 * threads, so a 2-core box gets two scans at once and a 16-core box sixteen.
 *
 * Memory stays flat: shards are disjoint, so total resident vectors are the
 * same as a single-process load.
 */

import path from 'node:path';
import { Worker } from 'node:worker_threads';
import type { PlanItem } from './scan';
import type { Cand, ManifestSegmentEntry, Metric } from './types';

export interface PoolScanRequest {
  q: Float32Array;
  metric: Metric;
  qTokens: string[] | null;
  keep: number;
  filterSpec?: Record<string, unknown>;
  useLex: boolean;
  wantVec: boolean;
  qc?: Int8Array;
  qScale?: number;
  qb?: Int32Array;
  quantize: 'auto' | 'binary' | 'int8' | 'off';
  rescore: number;
  collect: number;
  plan: PlanItem[];
}

export interface PoolScanResult {
  cands: Cand[];
  scanned: number;
  rescored: number;
  touched: number;
  indexed: number;
  mode: 'float32' | 'int8' | 'binary';
  scanMs: number;
}

interface PendingScan {
  resolve: (r: PoolScanResult) => void;
  reject: (e: Error) => void;
  cands: Cand[];
  scanned: number;
  touched: number;
  indexed: number;
  mode: 'float32' | 'int8' | 'binary';
  remaining: number;
  t0: number;
}

interface PendingRescore {
  resolve: (scores: number[]) => void;
  reject: (e: Error) => void;
  out: number[];
  remaining: number;
}

interface WorkerMsg {
  type: string;
  reqId?: number;
  cands?: Cand[];
  scanned?: number;
  rescored?: number;
  touched?: number;
  indexed?: number;
  mode?: 'float32' | 'int8' | 'binary';
  scanMs?: number;
  rows?: number;
  slots?: number[];
  scores?: number[];
  message?: string;
}

export class WorkerPool {
  readonly size: number;
  readonly loadMs: number;
  readonly rows: number;
  private readonly workers: Worker[];
  private readonly owned: Map<number, Set<string>>;
  private readonly pending = new Map<number, PendingScan>();
  private readonly pendingRescore = new Map<number, PendingRescore>();
  private nextId = 1;
  private closed = false;

  private constructor(workers: Worker[], owned: Map<number, Set<string>>, loadMs: number, rows: number) {
    this.workers = workers;
    this.owned = owned;
    this.loadMs = loadMs;
    this.rows = rows;
    this.size = workers.length;
  }

  static async create(dir: string, entries: ManifestSegmentEntry[], size: number): Promise<WorkerPool> {
    const n = Math.max(1, Math.min(size, Math.max(1, entries.length)));
    const workerPath = path.join(__dirname, 'worker.js');
    const workers: Worker[] = [];
    const owned = new Map<number, Set<string>>();
    const shards: ManifestSegmentEntry[][] = [];
    const t0 = performance.now();

    for (let i = 0; i < n; i++) {
      const shard: ManifestSegmentEntry[] = [];
      const ids = new Set<string>();
      for (let j = i; j < entries.length; j += n) {
        shard.push(entries[j]);
        ids.add(entries[j].id);
      }
      owned.set(i, ids);
      shards.push(shard);
      workers.push(new Worker(workerPath));
    }

    const pool = new WorkerPool(workers, owned, 0, 0);
    const ready = workers.map(
      (w, i) =>
        new Promise<number>((resolve, reject) => {
          const onMsg = (msg: WorkerMsg): void => {
            if (msg.type === 'ready') {
              w.off('message', onMsg);
              resolve(msg.rows ?? 0);
            } else if (msg.type === 'error') {
              w.off('message', onMsg);
              reject(new Error(`worker init failed: ${msg.message ?? 'unknown'}`));
            }
          };
          w.on('message', onMsg);
          w.once('error', reject);
          w.postMessage({ type: 'init', dir, entries: shards[i] });
        }),
    );

    workers.forEach((w) => {
      w.on('message', (msg: WorkerMsg) => pool.handle(msg));
      w.on('error', (err) => pool.failAll(err));
    });

    const rows = (await Promise.all(ready)).reduce((a, b) => a + b, 0);
    (pool as { rows: number }).rows = rows;
    (pool as { loadMs: number }).loadMs = performance.now() - t0;
    return pool;
  }

  private handle(msg: WorkerMsg): void {
    if (msg.reqId === undefined) return;

    if (msg.type === 'scan') {
      const p = this.pending.get(msg.reqId);
      if (!p) return;
      if (msg.cands) for (const c of msg.cands) p.cands.push(c);
      p.scanned += msg.scanned ?? 0;
      p.touched += msg.touched ?? 0;
      p.indexed += msg.indexed ?? 0;
      if (msg.mode && msg.mode !== 'float32') p.mode = msg.mode;
      p.remaining--;
      if (p.remaining === 0) {
        this.pending.delete(msg.reqId);
        p.resolve({
          cands: p.cands,
          scanned: p.scanned,
          rescored: 0,
          touched: p.touched,
          indexed: p.indexed,
          mode: p.mode,
          scanMs: performance.now() - p.t0,
        });
      }
      return;
    }

    if (msg.type === 'rescore') {
      const p = this.pendingRescore.get(msg.reqId);
      if (!p) return;
      const slots = msg.slots ?? [];
      const scores = msg.scores ?? [];
      for (let i = 0; i < slots.length; i++) p.out[slots[i]] = scores[i] ?? NaN;
      p.remaining--;
      if (p.remaining === 0) {
        this.pendingRescore.delete(msg.reqId);
        p.resolve(p.out);
      }
      return;
    }

    if (msg.type === 'error') {
      const scan = this.pending.get(msg.reqId);
      if (scan) {
        this.pending.delete(msg.reqId);
        scan.reject(new Error(msg.message ?? 'worker error'));
        return;
      }
      const rescore = this.pendingRescore.get(msg.reqId);
      if (rescore) {
        this.pendingRescore.delete(msg.reqId);
        rescore.reject(new Error(msg.message ?? 'worker error'));
      }
    }
  }

  private failAll(err: Error): void {
    for (const [id, p] of this.pending) {
      this.pending.delete(id);
      p.reject(err);
    }
    for (const [id, p] of this.pendingRescore) {
      this.pendingRescore.delete(id);
      p.reject(err);
    }
  }

  async scan(req: PoolScanRequest): Promise<PoolScanResult> {
    if (this.closed) throw new Error('worker pool is closed');

    const byWorker = new Map<number, PlanItem[]>();
    for (const item of req.plan) {
      for (const [i, ids] of this.owned) {
        if (ids.has(item.segId)) {
          const list = byWorker.get(i);
          if (list) list.push(item);
          else byWorker.set(i, [item]);
          break;
        }
      }
    }
    if (byWorker.size === 0) {
      return { cands: [], scanned: 0, rescored: 0, touched: 0, indexed: 0, mode: 'float32', scanMs: 0 };
    }

    const reqId = this.nextId++;
    const t0 = performance.now();
    const done = new Promise<PoolScanResult>((resolve, reject) => {
      this.pending.set(reqId, {
        resolve,
        reject,
        cands: [],
        scanned: 0,
        touched: 0,
        indexed: 0,
        mode: 'float32',
        remaining: byWorker.size,
        t0,
      });
    });

    for (const [i, plan] of byWorker) {
      this.workers[i].postMessage({
        type: 'scan',
        reqId,
        q: req.q,
        metric: req.metric,
        qTokens: req.qTokens,
        keep: req.keep,
        filterSpec: req.filterSpec,
        useLex: req.useLex,
        wantVec: req.wantVec,
        qc: req.qc,
        qScale: req.qScale,
        qb: req.qb,
        quantize: req.quantize,
        rescore: req.rescore,
        collect: req.collect,
        plan,
      });
    }
    return done;
  }

  /**
   * Rescore specific (segment, row) pairs in float32 on the thread that owns
   * them. One message per involved thread; a segment without a float32 copy
   * yields NaN and keeps its approximate score.
   */
  async rescore(items: { seg: string; row: number }[], q: Float32Array, metric: Metric): Promise<number[]> {
    if (this.closed) throw new Error('worker pool is closed');
    const out = new Array<number>(items.length).fill(NaN);
    if (items.length === 0) return out;

    const byWorker = new Map<number, { slots: number[]; items: { seg: string; row: number }[] }>();
    for (let i = 0; i < items.length; i++) {
      for (const [w, ids] of this.owned) {
        if (ids.has(items[i].seg)) {
          const bucket = byWorker.get(w);
          if (bucket) {
            bucket.slots.push(i);
            bucket.items.push(items[i]);
          } else {
            byWorker.set(w, { slots: [i], items: [items[i]] });
          }
          break;
        }
      }
    }
    if (byWorker.size === 0) return out;

    const reqId = this.nextId++;
    const done = new Promise<number[]>((resolve, reject) => {
      this.pendingRescore.set(reqId, { resolve, reject, out, remaining: byWorker.size });
    });
    for (const [w, bucket] of byWorker) {
      this.workers[w].postMessage({
        type: 'rescore',
        reqId,
        q,
        metric,
        slots: bucket.slots,
        items: bucket.items,
      });
    }
    return done;
  }

  /** tell the owning thread to reload a segment whose docs changed on disk */
  reloadSegment(dir: string, entry: ManifestSegmentEntry): void {
    for (const [i, ids] of this.owned) {
      if (ids.has(entry.id)) {
        this.workers[i].postMessage({ type: 'add', dir, entry });
        return;
      }
    }
  }

  /** push a new tombstone mask to the thread that owns the segment */
  setTombstones(segId: string, alive: Uint8Array): void {
    for (const [i, ids] of this.owned) {
      if (ids.has(segId)) {
        this.workers[i].postMessage({ type: 'tombstones', id: segId, alive });
        return;
      }
    }
  }

  /** register a freshly written segment on the least loaded thread */
  addSegment(dir: string, entry: ManifestSegmentEntry): void {
    let target = 0;
    let best = Infinity;
    for (const [i, ids] of this.owned) {
      if (ids.size < best) {
        best = ids.size;
        target = i;
      }
    }
    this.owned.get(target)?.add(entry.id);
    this.workers[target].postMessage({ type: 'add', dir, entry });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.failAll(new Error('pool closed'));
    await Promise.all(this.workers.map((w) => w.terminate()));
  }
}
