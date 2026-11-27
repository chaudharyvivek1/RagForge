/**
 * Synthetic corpus generator, used by the demo CLI and the benchmark.
 * Clustered so the IVF router has something real to prune.
 */

import { gaussian, mulberry32, normalizeAt } from './math';
import type { DocRecord } from './types';

const TOPICS: string[][] = [
  ['invoice', 'payment', 'gst', 'billing', 'refund', 'ledger', 'receipt', 'audit'],
  ['kubernetes', 'pod', 'cluster', 'deployment', 'helm', 'node', 'container', 'ingress'],
  ['vector', 'embedding', 'similarity', 'recall', 'index', 'ann', 'quantize', 'centroid'],
  ['invoice', 'shipping', 'courier', 'consignment', 'warehouse', 'dispatch', 'freight'],
  ['patient', 'diagnosis', 'dosage', 'clinic', 'report', 'scan', 'therapy', 'ward'],
  ['contract', 'clause', 'liability', 'indemnity', 'termination', 'arbitration', 'party'],
  ['churn', 'retention', 'cohort', 'revenue', 'pricing', 'discount', 'renewal', 'upsell'],
  ['latency', 'throughput', 'cache', 'shard', 'replica', 'failover', 'backpressure'],
];

const FILLER = ['the', 'and', 'for', 'with', 'from', 'this', 'that', 'record', 'note', 'entry', 'summary', 'case'];

export interface GenOptions {
  count: number;
  dim: number;
  clusters?: number;
  seed?: number;
  /** noise added around each cluster centre; bigger = harder routing */
  spread?: number;
}

export interface Corpus {
  docs: DocRecord[];
  vectors: Float32Array;
}

export function generateCorpus(opts: GenOptions): Corpus {
  const { count, dim } = opts;
  const clusters = Math.max(1, Math.min(opts.clusters ?? 24, count));
  // spread is the length of the noise vector, not per-dimension: without this
  // the noise grows with sqrt(dim) and swamps the cluster centres
  const spread = opts.spread ?? 0.35;
  const noise = spread / Math.sqrt(dim);
  const rnd = mulberry32(opts.seed ?? 7);

  const centers = new Float32Array(clusters * dim);
  for (let c = 0; c < clusters; c++) {
    const off = c * dim;
    for (let d = 0; d < dim; d++) centers[off + d] = gaussian(rnd);
    normalizeAt(centers, off, dim);
  }

  const vectors = new Float32Array(count * dim);
  const docs: DocRecord[] = new Array(count);

  for (let i = 0; i < count; i++) {
    const c = Math.floor(rnd() * clusters);
    const off = i * dim;
    const co = c * dim;
    for (let d = 0; d < dim; d++) vectors[off + d] = centers[co + d] + gaussian(rnd) * noise;
    normalizeAt(vectors, off, dim);

    const vocab = TOPICS[c % TOPICS.length];
    const words: string[] = [];
    const n = 8 + Math.floor(rnd() * 8);
    for (let w = 0; w < n; w++) {
      const bag = rnd() < 0.75 ? vocab : FILLER;
      words.push(bag[Math.floor(rnd() * bag.length)]);
    }

    docs[i] = {
      id: `doc-${String(i).padStart(7, '0')}`,
      text: words.join(' '),
      meta: {
        topic: c,
        bucket: c % 4,
        year: 2019 + (i % 7),
        score: Math.round(rnd() * 1000) / 10,
        lang: i % 5 === 0 ? 'hi' : 'en',
      },
    };
  }

  return { docs, vectors };
}
