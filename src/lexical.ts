/**
 * Lexical half of a hybrid search: a small in-memory inverted index with BM25.
 * Built per segment at load time from `docs[].text`. Costs O(tokens) memory and
 * nothing per query beyond the query's own terms.
 */

import type { DocRecord } from './types';

const STOP = new Set([
  'the', 'a', 'an', 'and', 'or', 'of', 'to', 'in', 'is', 'it', 'for', 'on',
  'that', 'this', 'with', 'as', 'at', 'by', 'be', 'are', 'was', 'from',
]);

export function tokenize(s: string): string[] {
  const out: string[] = [];
  // keeps latin, digits and Devanagari; splits everything else
  const parts = s.toLowerCase().split(/[^0-9a-z\u0900-\u097f]+/);
  for (const p of parts) {
    if (p.length > 1 && !STOP.has(p)) out.push(p);
  }
  return out;
}

export interface LexIndex {
  /** term -> (local row -> term frequency) */
  postings: Map<string, Map<number, number>>;
  /** document frequency per term */
  df: Map<string, number>;
  lengths: Int32Array;
  avgdl: number;
  n: number;
}

export function buildLexIndex(docs: DocRecord[], tokenizeFn: (s: string) => string[] = tokenize): LexIndex {
  const postings = new Map<string, Map<number, number>>();
  const df = new Map<string, number>();
  const lengths = new Int32Array(docs.length);
  let totalLen = 0;

  for (let row = 0; row < docs.length; row++) {
    const text = docs[row].text;
    if (!text) continue;
    const toks = tokenizeFn(text);
    lengths[row] = toks.length;
    totalLen += toks.length;
    for (const t of toks) {
      let m = postings.get(t);
      if (!m) {
        m = new Map<number, number>();
        postings.set(t, m);
      }
      m.set(row, (m.get(row) ?? 0) + 1);
    }
  }
  for (const [t, m] of postings) df.set(t, m.size);

  return {
    postings,
    df,
    lengths,
    avgdl: docs.length > 0 ? totalLen / docs.length : 0,
    n: docs.length,
  };
}

/**
 * BM25 score for every row of one segment. Rows without a hit stay at 0.
 * Returns a dense Float32Array so the caller can index it by row directly.
 */
export function bm25Scores(
  idx: LexIndex,
  qTokens: string[],
  k1 = 1.2,
  b = 0.75,
): Float32Array {
  const scores = new Float32Array(idx.n);
  if (qTokens.length === 0) return scores;
  const avgdl = idx.avgdl > 0 ? idx.avgdl : 1;

  for (const t of qTokens) {
    const posting = idx.postings.get(t);
    if (!posting) continue;
    const df = idx.df.get(t) ?? 1;
    const idf = Math.log(1 + (idx.n - df + 0.5) / (df + 0.5));
    for (const [row, tf] of posting) {
      const dl = idx.lengths[row];
      const norm = tf * (k1 + 1);
      const denom = tf + k1 * (1 - b + (b * dl) / avgdl);
      scores[row] += idf * (norm / denom);
    }
  }
  return scores;
}
