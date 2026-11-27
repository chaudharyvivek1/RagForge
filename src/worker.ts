/**
 * Worker thread: owns a disjoint subset of the segments and scans them.
 * Memory stays flat because shards never overlap.
 */

import { parentPort } from 'node:worker_threads';
import { scoreRow } from './math';
import { loadSegment } from './segment';
import type { LoadedSegment } from './segment';
import { scanPlan } from './scan';
import type { PlanItem } from './scan';
import type { LexIndex } from './lexical';
import type { Cand, ManifestSegmentEntry, Metric } from './types';

if (!parentPort) throw new Error('worker.ts must run as a worker thread');
const port = parentPort;

const segs = new Map<string, LoadedSegment>();
const lex = new Map<string, LexIndex>();

interface InitMsg {
  type: 'init';
  dir: string;
  entries: ManifestSegmentEntry[];
}
interface ScanMsg {
  type: 'scan';
  reqId: number;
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
interface RescoreMsg {
  type: 'rescore';
  reqId: number;
  q: Float32Array;
  metric: Metric;
  slots: number[];
  items: { seg: string; row: number }[];
}
interface AddMsg {
  type: 'add';
  dir: string;
  entry: ManifestSegmentEntry;
}
interface TombstoneMsg {
  type: 'tombstones';
  id: string;
  alive: Uint8Array;
}
type InMsg = InitMsg | ScanMsg | AddMsg | RescoreMsg | TombstoneMsg | { type: 'stats' } | { type: 'close' };

function transferList(cands: Cand[]): ArrayBuffer[] {
  const out: ArrayBuffer[] = [];
  for (const c of cands) {
    if (c.vec) out.push(c.vec.buffer as ArrayBuffer);
  }
  return out;
}

port.on('message', async (msg: InMsg) => {
  try {
    if (msg.type === 'init') {
      const t0 = performance.now();
      for (const e of msg.entries) {
        const seg = await loadSegment(msg.dir, e);
        segs.set(seg.id, seg);
      }
      let rows = 0;
      for (const s of segs.values()) rows += s.count;
      port.postMessage({
        type: 'ready',
        segments: segs.size,
        rows,
        loadMs: performance.now() - t0,
      });
      return;
    }

    if (msg.type === 'add') {
      const seg = await loadSegment(msg.dir, msg.entry);
      segs.set(seg.id, seg);
      port.postMessage({ type: 'added', id: seg.id });
      return;
    }

    if (msg.type === 'stats') {
      let rows = 0;
      for (const s of segs.values()) rows += s.count;
      port.postMessage({ type: 'stats', segments: segs.size, rows });
      return;
    }

    if (msg.type === 'scan') {
      const t0 = performance.now();
      const res = scanPlan(segs, lex, msg.plan, {
        q: msg.q,
        metric: msg.metric,
        qTokens: msg.qTokens,
        keep: msg.keep,
        filterSpec: msg.filterSpec,
        useLex: msg.useLex,
        wantVec: msg.wantVec,
        qc: msg.qc,
        qScale: msg.qScale,
        qb: msg.qb,
        quantize: msg.quantize,
        rescore: msg.rescore,
        collect: msg.collect,
      });
      port.postMessage(
        {
          type: 'scan',
          reqId: msg.reqId,
          cands: res.cands,
          scanned: res.scanned,
          rescored: res.rescored,
          touched: res.touched,
          indexed: res.indexed,
          mode: res.mode,
          scanMs: performance.now() - t0,
        },
        transferList(res.cands),
      );
      return;
    }

    if (msg.type === 'tombstones') {
      const seg = segs.get(msg.id);
      if (seg) {
        seg.alive = msg.alive;
        seg.deleted = msg.alive.reduce((a, v) => a + (v === 0 ? 1 : 0), 0);
      }
      port.postMessage({ type: 'tombstoned', id: msg.id });
      return;
    }

    if (msg.type === 'rescore') {
      const scores: number[] = new Array(msg.items.length).fill(NaN);
      for (let i = 0; i < msg.items.length; i++) {
        const seg = segs.get(msg.items[i].seg);
        if (!seg || !seg.data) continue; // codes-only segment: keep the approximate score
        scores[i] = scoreRow(seg.data, msg.items[i].row * seg.dim, msg.q, seg.dim, seg.metric);
      }
      port.postMessage({ type: 'rescore', reqId: msg.reqId, slots: msg.slots, scores });
      return;
    }

    if (msg.type === 'close') {
      process.exit(0);
    }
  } catch (err) {
    port.postMessage({
      type: 'error',
      reqId: (msg as ScanMsg).reqId ?? 0,
      message: err instanceof Error ? err.message : String(err),
    });
  }
});
