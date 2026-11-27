# Tuning: which setting is optimal, and the numbers behind it

Every claim here is measured by `bench/matrix.ts` on this 2-vCPU / 2 GB box, with
recall compared against a full float32 scan of the same corpus. Raw tables:
`docs/BENCHMARKS.md`. Reproduce any row with the command printed above its table.

The one-line answer: **plain float32 with `topCells` ≈ 2–4 is the fastest thing
here at ≥ 95 % recall.** Quantisation is a memory decision, not a speed one, in
Node. Sort and hybrid are the expensive features. Worker threads only pay off on
real cores.

---

## 1. Read this before trusting any default

Same code, same parameters, four different data distributions — 50 000 × 128,
`topCells=8`:

| shape | float32 recall@10 | int8 + rescore | binary + rescore | what it means |
|---|---|---|---|---|
| clustered | 100 % @ 5.4 ms | 100 % @ 5.8 ms | 68 % @ 2.1 ms | the friendly case |
| isotropic | **43.7 %** @ 5.0 ms | 43.7 % | 21.7 % | no cluster structure → the router cannot prune |
| skewed | 99 % @ 7.9 ms | 99 % | **5 %** | binary collapses when a few dims dominate |
| near-duplicate | 100 % @ 4.7 ms | 100 % | 100 % @ 2.3 ms | binary is excellent here |

Two conclusions that no default can paper over:

- **The router sets the recall ceiling, not the codes.** On isotropic data every
  code type lands on the same 43.7 %: the true neighbours are spread across all
  cells, so pruning loses them before scoring starts. If your embeddings look
  isotropic, raise `topCells` (or use `exact`) — changing quantisation will not
  help.
- **Binary quantisation is data-dependent, not a free 32×.** It needs a centred,
  high-dimensional distribution, which is exactly what Qdrant's documentation
  says: "only efficient for high-dimensional vectors and requires a centered
  distribution of vector components". The skewed corpus here is the
  counter-example: 5 % recall.

## 2. `topCells` is the dial

200 000 × 128, clustered, float32:

| topCells | rows scored | % corpus | p50 | recall@10 |
|---|---|---|---|---|
| 2 | 6 436 | 3.2 % | **4.45 ms** | 98.0 % |
| 4 | 12 675 | 6.3 % | 7.67 ms | 98.5 % |
| 8 | 25 014 | 12.5 % | 15.30 ms | 99.7 % |
| 16 | 49 855 | 24.9 % | 26.15 ms | 100 % |
| 32 | 99 959 | 50.0 % | 49.71 ms | 100 % |

Cost is linear in rows scored, and recall saturates fast. **Start at 2–4 and only
raise it if your measured recall is short of target.** This matches the published
guidance for IVF in general: probes are the speed/recall dial, and returns
diminish quickly past a small multiple of the default — Timescale's tuning guide
makes the same point ("a third of the auto value gives ~0.90 recall at several
times the throughput").

## 3. Quantisation: memory, not speed

int8, 200 000 × 128, `topCells=4`:

| rescore | p50 | recall@10 | candidates repaired |
|---|---|---|---|
| 0 (off) | 9.80 ms | 94.2 % | 0 |
| 32 | **9.74 ms** | 98.5 % | 32 |
| 128 | 11.83 ms | 98.5 % | 128 |
| 512 | 17.03 ms | 98.5 % | 512 |

- int8 costs **25–40 % more time** than float32 for the same recall on this box
  (9.74 ms at its default rescore of 32, against 7.67 ms for float32 at the same
  `topCells`), and buys **4× less vector memory**. That is the trade: RAM, not
  latency.
- 32 candidates is enough to repair int8 at 128 dims. Deeper is waste — hence the
  default of 32 for int8 segments.
- Why int8 is not *faster* here, when Qdrant reports a 4× speedup: their kernel
  uses a CPU SIMD instruction on 8-bit integers. V8 has no such thing, and
  `Int8Array` element access is measurably slower per element than
  `Float32Array` (0.86–0.89× in a micro-benchmark). Same idea, different engine.

Binary, 200 000 × 128, `topCells=4`:

| rescore | p50 | recall@10 |
|---|---|---|
| 0 | 2.85 ms | 9.8 % |
| 32 | 3.25 ms | 30.3 % |
| 128 | 4.65 ms | 68.7 % |
| 512 | 10.95 ms | 98.5 % |

Binary needs a **very** deep rescore at 128 dims — deep enough that it is slower
than plain float32 with `topCells=2` (4.45 ms). It only wins where the codes are
almost as informative as the vectors: near-duplicate corpora (100 % recall at
2.3 ms, half the float32 time) and high-dimensional models. Qdrant's own sweep
agrees on the mechanism: binary without rescoring is 53–77 % accurate, with
rescoring 97–99 %, and 3× oversampling is their starting point — with the caveat
that lower-dimensional models gain far less.

**So:**

| your constraint | use |
|---|---|
| default, best latency at high recall | `quantize: 'off'`, `topCells: 2–4` |
| RAM is the problem (4× smaller) | `int8` codes, `rescore: 32` |
| near-duplicate or ≥ 768-dim embeddings, RAM critical | `binary`, `rescore: 512+`, verify recall first |
| you need exact answers | `exact: true`, `quantize: 'off'` |

## 4. Feature costs (200 000 × 128, k=10)

| operation | p50 | vs baseline |
|---|---|---|
| search, k=1 / 10 / 100 | 12.2 / 13.3 / 13.0 ms | `k` barely matters — the scan dominates |
| + equality filter | 15.3 ms | +15 % |
| + range filter | 13.5 ms | +2 % |
| + logical `$and`/`$or` | 20.5 ms | +54 % |
| + `$regex` on text | 15.7 ms | +18 % |
| + a 1 %-selective filter | **8.9 ms** | **−33 %** — rows that fail the filter are never scored |
| + sort by payload | 55.9 ms | +320 % (collects and orders every routed row) |
| + hybrid (BM25 + vector) | 37.7 ms | +183 % |
| + MMR | 11.9 ms | −11 % (reorders 40 candidates, no extra scan) |
| offset 500 | 24.1 ms | +81 % (deeper pool) |
| exact full scan | 85.6 ms | 6.4× baseline — this is the ground-truth cost |

Practical reading:

- **Selective filters are free money.** They skip scoring, so a 1 % filter is
  *faster* than no filter. Filter first, always.
- **Sort is the expensive feature.** It has to see every routed row. Keep sorted
  queries off hot paths, or narrow them with a filter (51.7 ms with a filter vs
  55.9 ms without — the filter pays for itself by shrinking the collected set).
- **Hybrid costs a full BM25 pass** over each touched segment. Worth it for
  keyword recall, not worth it for every query.

## 5. Concurrency and workers

| setup | throughput |
|---|---|
| 1 process, 8 concurrent clients | 61 qps |
| 2 worker threads, same load | 43 qps |

Worker threads **lose** on this box: two vCPUs are SMT siblings sharing one core's
execution units, and the scan is bound by per-element work. The same test on
independent cores is the only way to know for your hardware — measure before you
enable `--workers`. The feature exists for real multi-core machines, where shards
run genuinely in parallel.

## 6. Writes

| operation | throughput |
|---|---|
| upsert (batches of 500, int8 codes) | ~4 400 docs/s |
| delete by filter (tombstones) | ~132 000 rows/s |
| cold load, 200 000 × 128 | 2.3 s, 807 MB RSS |

Writes are dominated by segment building (k-means over the new rows), so batch
them: 500-doc batches amortise the centroid work, single-doc upserts do not.
Deletes are just tombstone writes and are cheap; `compact` is where the space
comes back.

## 7. When to shard

| corpus | bytes/vector (float32 + int8) | nodes at ~2 GB of vectors |
|---|---|---|
| 1e6 | 640 B | 1 |
| 1e8 | 640 B | ~30 |
| 1e9 | 640 B | ~300 |
| 1e12 | 640 B | ~298 000 |

Below ~1M vectors, one process with no index at all is competitive — the same
finding raggio reports from their 553k benchmark ("don't index below ~1M
vectors"). Between 1M and 100M, this design's IVF cells do the work on one box.
Past that, shard by directory and put a router in front; a trillion vectors is a
distributed-systems problem (3 PB in float32), not a tuning problem.

## 8. A tuning procedure that works

1. Build a directory from your **real embeddings** (`cli ingest`).
2. Measure recall at your target `k` against `exact: true` on 50 held-out queries
   — NVIDIA's tuning guide is explicit that ground truth plus held-out queries is
   the only honest baseline.
3. Sweep `topCells` ∈ {2, 4, 8, 16} and pick the smallest that meets your recall
   target. Exploratory search tolerates 0.8; near-exact retrieval wants 0.95+.
4. Only then decide quantisation, and only if RAM forces it: `int8` for a
   predictable 4×, `binary` for 32× on near-duplicate or high-dimensional data.
5. Re-tune after changing the embedding model, the corpus, or the hardware —
   every number above moved when any of those changed.

```bash
node dist/bench/matrix.js --phase sweep --rows 200000 --dim 128 --shape clustered
node dist/bench/matrix.js --report
```

## Sources

- NVIDIA cuVS, *Tuning Indexes* — IVF knobs (lists, probes, quantisation,
  refinement), tune against exact ground truth, validate on held-out queries.
- Timescale pg_vectorsearch, `docs/tuning.md` — defaults target ~0.95 recall@10;
  a third of the automatic probe count gives ~0.90 at several times the
  throughput.
- raggio, *Vector indexing* — measured IVF vs flat scan at 553k and 2.2M:
  indexing is not worth it below ~1M vectors; large filtered searches can get
  slower with IVF.
- Qdrant, *Quantization* — scalar is 4× with under ~1 % error; binary is 32× and
  needs rescoring, 3× oversampling as a starting point, and only suits
  high-dimensional, centred distributions.
- EnterpriseDB, *Measuring recall* — how to measure recall honestly; the target
  depends on the use case (0.8 exploratory, 0.95+ near-exact).
