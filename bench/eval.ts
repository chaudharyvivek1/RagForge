/**
 * Retrieval evaluation on your own queries.
 *
 * A vector database's own benchmarks tell you how fast it scans; only your
 * queries tell you whether retrieval is good. This reads a JSONL of real
 * questions with the documents that should come back, and reports the three
 * metrics that matter for RAG:
 *
 *   recall@k  did the expected documents appear in the top k
 *   MRR@k     how high the first expected document ranked
 *   nDCG@k    ranking quality with graded relevance (an expected doc at rank 1
 *             is worth more than at rank 5)
 *
 *   node dist/bench/eval.js --dir data --queries eval.jsonl
 *   node dist/bench/eval.js --dir data --queries eval.jsonl --sweep 2,4,8,16
 *
 * Query file, one object per line:
 *   {"query": "how is PF deducted", "vector": [...], "expected": ["doc-12", "doc-88"]}
 *   {"query": "how is PF deducted", "expected": ["doc-12"]}     // text-only
 *
 * `vector` is optional: without it the query text is embedded with the built-in
 * hashed embedder, which is fine for wiring up the harness but not for judging
 * semantic quality — pass real query embeddings for that.
 */

import fsp from 'node:fs/promises';
import path from 'node:path';
import { VectorStore } from '../src/store';
import type { SearchOptions } from '../src/types';

function flag(argv: string[], name: string, fallback: string): string {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
}

interface EvalQuery {
  query: string;
  vector?: number[];
  expected: string[];
  filter?: Record<string, unknown>;
}

interface Score {
  recall: number;
  mrr: number;
  ndcg: number;
}

function scoreQuery(hits: string[], expected: string[], k: number): Score {
  const truth = new Set(expected);
  const top = hits.slice(0, k);
  const found = top.filter((id) => truth.has(id));
  const recall = expected.length === 0 ? 0 : found.length / expected.length;

  let mrr = 0;
  for (let i = 0; i < top.length; i++) {
    if (truth.has(top[i])) {
      mrr = 1 / (i + 1);
      break;
    }
  }

  // binary relevance: 1 for an expected doc, 0 otherwise
  let dcg = 0;
  for (let i = 0; i < top.length; i++) {
    if (truth.has(top[i])) dcg += 1 / Math.log2(i + 2);
  }
  let idcg = 0;
  for (let i = 0; i < Math.min(expected.length, k); i++) idcg += 1 / Math.log2(i + 2);
  const ndcg = idcg === 0 ? 0 : dcg / idcg;

  return { recall, mrr, ndcg };
}

async function evaluate(
  store: VectorStore,
  queries: EvalQuery[],
  k: number,
  opts: Omit<SearchOptions, 'k'>,
): Promise<{ scores: Score; perQuery: { q: string; score: Score; got: string[] }[] }> {
  const perQuery: { q: string; score: Score; got: string[] }[] = [];
  for (const item of queries) {
    const res = await store.search({
      ...opts,
      k,
      ...(item.vector ? { vector: item.vector } : { text: item.query }),
      ...(item.filter ? { filter: item.filter } : {}),
    } as SearchOptions);
    const got = res.hits.map((h) => h.id);
    perQuery.push({ q: item.query, score: scoreQuery(got, item.expected, k), got });
  }
  const avg = (pick: (s: Score) => number): number =>
    perQuery.reduce((a, p) => a + pick(p.score), 0) / Math.max(1, perQuery.length);
  return { scores: { recall: avg((s) => s.recall), mrr: avg((s) => s.mrr), ndcg: avg((s) => s.ndcg) }, perQuery };
}

const pct = (v: number): string => `${(v * 100).toFixed(1)}%`;

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const dir = flag(argv, 'dir', 'data');
  const file = flag(argv, 'queries', '');
  const k = Number(flag(argv, 'k', '10'));
  const sweep = flag(argv, 'sweep', '');
  if (!file) throw new Error('pass --queries eval.jsonl (see the header of this file for the format)');

  const raw = await fsp.readFile(path.resolve(file), 'utf8');
  const queries: EvalQuery[] = raw
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line, i) => {
      const parsed = JSON.parse(line) as EvalQuery;
      if (!parsed.query && !parsed.vector) throw new Error(`line ${i + 1}: needs "query" or "vector"`);
      if (!Array.isArray(parsed.expected) || parsed.expected.length === 0) {
        throw new Error(`line ${i + 1}: needs a non-empty "expected" array`);
      }
      return parsed;
    });

  const store = await VectorStore.open({ dir });
  const stats = store.stats() as { rows: number; dim: number; segments: number; indexedFields?: string[] };
  console.log(
    `\neval: ${queries.length} queries against ${stats.rows.toLocaleString()} rows, dim ${stats.dim}, ` +
      `${stats.segments} segments, payload index on [${(stats.indexedFields ?? []).join(', ') || 'none'}]\n`,
  );

  const configs: { label: string; opts: Omit<SearchOptions, 'k'> }[] = [
    { label: 'default (int8 + rescore)', opts: {} },
    { label: 'float32 exact path', opts: { quantize: 'off' } },
  ];
  for (const cells of sweep
    .split(',')
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isFinite(n) && n > 0)) {
    configs.push({ label: `topCells=${cells}`, opts: { topCells: cells } });
  }

  console.log(`  ${'config'.padEnd(28)} recall@${k}    MRR    nDCG@${k}`);
  for (const cfg of configs) {
    const { scores } = await evaluate(store, queries, k, cfg.opts);
    console.log(
      `  ${cfg.label.padEnd(28)} ${pct(scores.recall).padStart(8)}  ${scores.mrr.toFixed(3)}  ${pct(scores.ndcg).padStart(6)}`,
    );
  }

  // the queries that are actually failing, which is the point of running this
  const worst = (await evaluate(store, queries, k, {})).perQuery
    .map((p) => ({ ...p, missed: p.got.length === 0 }))
    .sort((a, b) => a.score.recall - b.score.recall)
    .slice(0, 5);
  const failing = worst.filter((p) => p.score.recall < 1);
  if (failing.length > 0) {
    console.log('\n  weakest queries:');
    for (const f of failing) {
      console.log(`    recall ${pct(f.score.recall)}  "${f.q.slice(0, 60)}"  got: ${f.got.slice(0, 3).join(', ') || '—'}`);
    }
  }
  await store.close();
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
