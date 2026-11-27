/**
 * Corpus shapes for benchmarking. Real embeddings are not isotropic noise, so
 * testing on one distribution tells you very little. These four cover the range:
 *
 *   clustered    tight groups, the friendly case (like well-separated topics)
 *   isotropic    uniform on the sphere, the worst case for any partitioning
 *   skewed       a few dimensions dominate, like transformer embeddings
 *   neardup      many near-identical rows, like boilerplate-heavy RAG corpora
 */

import { gaussian, mulberry32, normalizeAt } from '../src/math';
import type { DocRecord } from '../src/types';

export type Shape = 'clustered' | 'isotropic' | 'skewed' | 'neardup';

export interface ShapeCorpus {
  docs: DocRecord[];
  vectors: Float32Array;
}

const WORDS = [
  'invoice', 'payment', 'gst', 'ledger', 'kubernetes', 'cluster', 'pod', 'vector',
  'embedding', 'recall', 'patient', 'diagnosis', 'contract', 'clause', 'churn',
  'renewal', 'latency', 'throughput', 'shard', 'replica',
];

export function makeVectors(shape: Shape, rows: number, dim: number, seed = 7): ShapeCorpus {
  const rnd = mulberry32(seed);
  const vectors = new Float32Array(rows * dim);

  if (shape === 'clustered') {
    const clusters = Math.max(8, Math.round(rows / 400));
    const centers = new Float32Array(clusters * dim);
    for (let c = 0; c < clusters; c++) {
      const off = c * dim;
      for (let d = 0; d < dim; d++) centers[off + d] = gaussian(rnd);
      normalizeAt(centers, off, dim);
    }
    const noise = 0.5 / Math.sqrt(dim);
    for (let i = 0; i < rows; i++) {
      const c = Math.floor(rnd() * clusters);
      const off = i * dim;
      for (let d = 0; d < dim; d++) vectors[off + d] = centers[c * dim + d] + gaussian(rnd) * noise;
      normalizeAt(vectors, off, dim);
    }
  } else if (shape === 'isotropic') {
    for (let i = 0; i < rows; i++) {
      const off = i * dim;
      for (let d = 0; d < dim; d++) vectors[off + d] = gaussian(rnd);
      normalizeAt(vectors, off, dim);
    }
  } else if (shape === 'skewed') {
    // per-dimension scale from a power law: a handful of dims carry the signal
    const scale = new Float32Array(dim);
    for (let d = 0; d < dim; d++) scale[d] = 1 / Math.pow(d + 1, 0.85);
    for (let i = 0; i < rows; i++) {
      const off = i * dim;
      for (let d = 0; d < dim; d++) vectors[off + d] = gaussian(rnd) * scale[d];
      normalizeAt(vectors, off, dim);
    }
  } else {
    // neardup: 1% templates, everything else is a template plus a whisper of noise
    const templates = Math.max(4, Math.round(rows / 100));
    const base = new Float32Array(templates * dim);
    for (let t = 0; t < templates; t++) {
      const off = t * dim;
      for (let d = 0; d < dim; d++) base[off + d] = gaussian(rnd);
      normalizeAt(base, off, dim);
    }
    for (let i = 0; i < rows; i++) {
      const t = Math.floor(rnd() * templates);
      const off = i * dim;
      for (let d = 0; d < dim; d++) vectors[off + d] = base[t * dim + d] + gaussian(rnd) * 0.02;
      normalizeAt(vectors, off, dim);
    }
  }

  const docs: DocRecord[] = new Array(rows);
  for (let i = 0; i < rows; i++) {
    const words: string[] = [];
    const n = 6 + Math.floor(rnd() * 6);
    for (let w = 0; w < n; w++) words.push(WORDS[Math.floor(rnd() * WORDS.length)]);
    docs[i] = {
      id: `${shape}-${String(i).padStart(7, '0')}`,
      text: words.join(' '),
      meta: {
        shape,
        bucket: i % 4,
        year: 2019 + (i % 7),
        score: Math.round(rnd() * 1000) / 10,
        lang: i % 5 === 0 ? 'hi' : 'en',
      },
    };
  }
  return { docs, vectors };
}
