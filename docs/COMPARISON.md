# Comparison: what this is, and what every parameter does

Two comparisons in one place:

- **Part A** — this engine against the other vector databases, in plain terms.
- **Part B** — every parameter against every other parameter, with the measured
  effect of changing it.
- **Part C** — ready-made configurations ("if you need X, use these numbers").
- **Part D** — how a query actually flows, step by step, with what each step costs.
- **Part E** — the glossary, so the tables read cleanly.

All numbers are from `docs/BENCHMARKS.md`, measured on this 2-vCPU box at
200 000 vectors × 128 dims unless the row says otherwise. Recall is always against
a full float32 scan.

---

# Part A — this engine vs the others

| | **ragforge** | Qdrant | Weaviate | pgvector | Milvus | Chroma | Pinecone | LanceDB |
|---|---|---|---|---|---|---|---|---|
| what it is | one Node process + a folder of JSON | Rust server, clusterable | Go server, clusterable | Postgres extension | distributed cluster | embedded / small server | managed SaaS | embedded columnar |
| install | `npm i`, no native build | binary / docker | binary / docker | `CREATE EXTENSION` | cluster | `pip install` | none | `pip install` |
| can you read the data with `cat`? | **yes, JSON** | no | no | yes (SQL) | no | sqlite | no | no (Lance) |
| index | IVF cells per segment | HNSW | HNSW | HNSW / IVFFlat | IVF, HNSW, DiskANN | HNSW | proprietary | IVF-PQ, HNSW |
| compression | int8 (4×), 1-bit (32×) | scalar, binary, PQ | PQ, BQ, SQ | halfvec, bit | PQ, SQ, BQ | none | proprietary | PQ, SQ, BQ |
| hybrid keyword + vector | **built in (BM25)** | via sparse vectors | built in | SQL `tsvector` | via sparse | no | sparse + dense | full-text |
| filter language | JSON, versioned, validated | JSON | GraphQL `where` | SQL | expr | JSON | JSON | SQL |
| sort by payload | yes | yes | yes | yes | limited | no | no | yes |
| delete / update | tombstones / payload | yes | yes | yes | yes | yes | yes | yes |
| transactions | no | no | no | **yes** | no | no | no | no |
| multi-node cluster | no (shard by directory) | yes | yes | Postgres scaling | **yes** | no | managed | no |
| auth | API keys + scopes | key / RBAC | key / OIDC | Postgres roles | RBAC | token | RBAC | enterprise |
| Prometheus metrics | yes | yes | yes | exporter | yes | partial | integration |
| GPU | no | no | no | no | **yes** | no | n/a | no |
| ops surface | 1 process, 1 dir, 1 port | server + cluster | server + cluster | your Postgres | cluster | 1 process | none | 1 process |

**Pick ragforge when:** you want a search box that deploys like a file, you want to
debug it by reading the data, you have 10⁵–10⁸ vectors, and you do not need
transactions or a cluster.

**Pick something else when:** you need multi-node replication with failover
(Qdrant/Milvus), vectors inside your existing Postgres with joins and ACID
(pgvector), GPU indexing at billions of vectors (Milvus), or a fully managed
service with no servers (Pinecone).

The honest one-liner: **this wins on deployment and debuggability, and loses on
scale-out, index sophistication and ecosystem.**

---

# Part B — parameter against parameter

### B1. `topCells` — the main dial (how many cells of each segment to scan)

200 000 × 128, clustered data, float32:

| topCells | rows scored | % of corpus | p50 | recall@10 | compared with topCells=2 |
|---|---|---|---|---|---|
| **2** | 6 436 | 3.2 % | **5.49 ms** | 98.0 % | baseline |
| 4 | 12 675 | 6.3 % | 8.90 ms | 98.5 % | +62 % time, +0.5 pts recall |
| 8 | 25 014 | 12.5 % | 13.51 ms | 99.7 % | +146 % time, +1.7 pts |
| 16 | 49 855 | 24.9 % | 25.12 ms | 100 % | +357 % time, +2.0 pts |
| 32 | 99 959 | 50.0 % | 49.03 ms | 100 % | +793 % time, +2.0 pts |

Read it as: **doubling `topCells` roughly doubles the time and buys well under a
point of recall past 4.** The dial is linear in cost and logarithmic in benefit.

### B2. `quantize` — how vectors are stored and scanned

Same data, same `topCells=2`, comparing the three storage forms (each measured on
its own dataset, because a segment stores either int8 or 1-bit codes):

| storage | code bytes/vector | total RAM/vector | p50 | recall@10 |
|---|---|---|---|---|
| float32 | 512 | 512 B | 5.49 ms | 98.0 % |
| int8 | 128 | **640 B** (codes + the float32 copy kept for rescoring) | 7.57 ms | 98.0 % |
| 1-bit | 16 | **528 B** (codes + the float32 copy) | 4.57 ms | 68.2 % |

Read the third column carefully: quantisation shrinks the **codes** 4× or 32×,
but the float32 copy stays in RAM so rescoring can repair the ranking. Total
resident memory therefore goes from 512 B to 640 B per vector — *up* by 25 % — not
down 4×. To actually get the 4× you delete the `.vec` file and accept approximate
scores (the segment still loads and answers; `timings.rescored` becomes 0).

With a deeper rescore the 1-bit row recovers: at `topCells=4`, `rescore=512` it
reaches **98.5 % at 9.80 ms**. So:

| you care about | choose | why |
|---|---|---|
| latency | **float32** | fastest at equal recall on this box |
| RAM (4× smaller) | **int8**, `rescore: 32` | same recall, ~30 % more time |
| RAM (32× smaller) | **1-bit**, `rescore: 512+` | only on near-duplicate or high-dim data |
| exact answers | `quantize: 'off'`, `exact: true` | 85.6 ms for 200k — the ground truth |

Why int8 is not *faster* here, when Qdrant reports 4×: their kernel uses a CPU
SIMD instruction on 8-bit integers. V8 has none, and `Int8Array` access is
measurably slower per element than `Float32Array`. Same idea, different engine.

### B3. `rescore` — how many candidates get repaired in float32

int8 at `topCells=4`:

| rescore | p50 | recall@10 |
|---|---|---|
| 0 (off) | 9.80 ms | 94.2 % |
| **32** (default) | 9.74 ms | 98.5 % |
| 128 | 11.83 ms | 98.5 % |
| 512 | 17.03 ms | 98.5 % |

1-bit at `topCells=4`:

| rescore | p50 | recall@10 |
|---|---|---|
| 0 | 2.85 ms | 9.8 % |
| 32 | 3.25 ms | 30.3 % |
| 128 | 4.65 ms | 68.7 % |
| **512** (default) | 9.80 ms | 98.5 % |

int8 is repaired by 32 candidates; 1-bit needs 512 at 128 dims. That is why the
default follows the codes on disk. Rescoring deeper than needed is pure waste.

### B3b. Payload index — jump instead of scan

Each segment carries an inverted index (`.idx`): field → value → row ids, plus
doc id → row. A filter with an equality term jumps to those rows instead of
evaluating the predicate on every routed row. 200 000 × 128, 40 queries per row:

| filter | without index | with index | |
|---|---|---|---|
| `{year: 2019, bucket: 2}` — 3.6 % of the corpus | 8.61 ms | **5.34 ms** | 1.6× |
| `{lang: "hi"}` — 20 % | 11.41 ms | **7.95 ms** | 1.4× |
| `{lang: "en"}` — 80 % | 16.44 ms | 16.08 ms | jump skipped, no gain |
| `count {year: 2019, bucket: 2}` | 33.25 ms | **6.82 ms** | 4.9× |

The jump is applied only when the posting list is a small enough share of the
segment that the intersection costs less than the predicate it replaces, so a
broad filter never gets slower. `timings.indexed` reports how many rows came from
the index.

What it can answer: `field: value`, `field: [a, b]`, `{$eq}`, `{$in}`, including
inside `$and`. What it cannot: ranges, `$regex`, `$contains`, `$or`, `$nor`,
`$not` — those still scan, correctly.

### B4. Data shape — the parameter you do not control

Same code, same settings (`topCells=8`), four distributions, 50 000 × 128:

| shape | float32 | int8 + rescore | 1-bit + rescore |
|---|---|---|---|
| clustered (topics) | 100 % @ 5.4 ms | 100 % @ 5.8 ms | 68 % @ 2.1 ms |
| isotropic (random) | **43.7 %** @ 5.0 ms | 43.7 % | 21.7 % |
| skewed (a few dims dominate) | 99 % @ 7.9 ms | 99 % | **5 %** |
| near-duplicate | 100 % @ 4.7 ms | 100 % | **100 % @ 2.3 ms** |

Two lessons: on isotropic data **no code type helps** — the router is the ceiling,
so raise `topCells`; and 1-bit codes are excellent on near-duplicates and useless
on skewed vectors.

### B5. Feature against feature (what each operation costs)

200 000 × 128, k=10, baseline search = 13.34 ms:

| operation | p50 | vs baseline | why |
|---|---|---|---|
| search k=1 | 12.24 ms | −8 % | the scan dominates, not the heap |
| search k=100 | 12.98 ms | −3 % | same |
| + equality filter | 15.29 ms | +15 % | predicate per row |
| + range filter | 13.53 ms | +1 % | numeric compare is cheap |
| + logical `$and`/`$or` | 20.50 ms | +54 % | several predicates per row |
| + `$regex` on text | 15.66 ms | +18 % | regex per row |
| + **1 %-selective filter** | **8.87 ms** | **−33 %** | failing rows are never scored |
| + `sort` by payload | 55.87 ms | **+320 %** | must see every routed row |
| + sort + filter | 51.71 ms | +288 % | the filter shrinks the sorted set |
| + hybrid (BM25 + vector) | 37.67 ms | +183 % | full BM25 pass per segment |
| + MMR | 11.87 ms | −11 % | reorders ~40 candidates, no extra scan |
| + `select` projection | 13.31 ms | −0 % | trims the response, not the work |
| offset 0 (page 1) | 13.64 ms | +2 % | |
| offset 500 | 24.11 ms | +81 % | deeper candidate pool |
| count with filter | 34.78 ms | n/a | linear scan of payloads, no scoring |
| exact full scan | 85.58 ms | +541 % | this is the ground-truth cost |

Rules that fall out of the table: **filter first** (selective filters are
free money), **keep sort off hot paths**, and **hybrid is a keyword-recall tool,
not a default**.

### B6. Execution mode

| mode | throughput (8 concurrent clients) | memory |
|---|---|---|
| 1 process | **61 qps** | vectors once |
| 2 worker threads | 43 qps | vectors once (disjoint shards) |

Worker threads lose on this box because two vCPUs are SMT siblings sharing one
core. They exist for real multi-core machines; measure before enabling.

### B7. Write and maintenance costs

| operation | throughput | note |
|---|---|---|
| upsert (batches of 500) | ~4 400 docs/s | dominated by segment build (k-means) |
| delete (tombstones) | ~132 000 rows/s | writes a small `.del` file, no rewrite |
| cold load, 200k × 128 | 2.3 s | 807 MB RSS |
| compact (purge + merge) | seconds per segment | rewrites files; run off-peak |

---

# Part C — ready-made configurations

| your situation | settings | expected (200k × 128, this box) |
|---|---|---|
| default RAG search | `quantize: 'off'`, `topCells: 2`, `k: 10` | 98 % recall, 5.5 ms |
| RAM tight (4× smaller) | `quantize: 'int8'`, `topCells: 2`, `rescore: 32` | 98 % recall, 7.6 ms |
| near-duplicate corpus, RAM critical | `quantize: 'binary'`, `topCells: 4`, `rescore: 512` | 98.5 % recall, 9.8 ms |
| 768–1536-dim embeddings | `quantize: 'binary'`, `rescore: 512`, verify recall first | binary improves with dimension |
| keyword-heavy queries | `text` + `vector` + `hybrid: 0.5–0.7` | +183 % time, much better exact-term recall |
| browsing / admin UI | `sort: 'year:desc'` + `filter` | +288 % time; never on the hot path |
| evaluation harness | `exact: true`, `quantize: 'off'` | ground truth, 85.6 ms |
| many queries per request | `POST /search/batch` (100 queries) | 12.8 ms per query, one round trip |

---

# Part D — how a query actually flows

```
POST /search {vector, k, filter}
  │
  ├─ 1. validate + normalise          ~0.05 ms   reject NaN, wrong dims, zero vector
  │
  ├─ 2. route                          ~1.1 ms   score the query against every cell
  │       16 segments × 64 centroids             centroid → keep the topCells cells
  │       → 6 436 rows to score                  → the row list to scan
  │
  ├─ 3. scan                         4.9–23 ms  per row: skip tombstone → skip filter
  │       float32 dot / int8 dot / Hamming       → score → push into a bounded heap
  │                                              (4.9 ms at topCells=2, 23 ms at 8)
  │
  ├─ 4. rescore (quantised only)       ~0.2 ms   top 32 (int8) or 512 (1-bit)
  │                                              candidates re-scored exactly
  │
  ├─ 5. fuse (optional)                ~24 ms    BM25 + vector, both min-max normalised
  │
  ├─ 6. rerank (optional)              ~0 ms     MMR over ~40 candidates
  │
  └─ 7. hydrate + project              ~0.1 ms   attach docs, apply `select`, offset, k
```

Those stage numbers are the `timings` object in every response, averaged over 40
warm queries at 200 000 × 128 with 16 segments × 64 cells — so you can reproduce
them on your own data by reading `timings` back:

```
float32, topCells=2   route 1.14  scan  4.88  merge 0.11  total  6.13 ms
int8,    topCells=2   route 1.16  scan  4.99  rescore 0.20  total  6.39 ms
float32, topCells=8   route 1.41  scan 23.08  merge 0.16  total 24.66 ms
```

What each step means for you:

- **Step 2 is why it is fast.** 16 segments × 64 cells = 1 024 centroid dot
  products (~1.1 ms) replace scanning 200 000 rows (~86 ms). It is also a floor:
  no `topCells` setting makes the query faster than the routing cost, which is
  why tiny indexes (below ~256 rows per segment) skip routing entirely.
- **Step 3 is why `topCells` is the dial.** Everything downstream operates on what
  this step produced.
- **Step 4 is why quantisation does not lose recall.** The codes only *choose*
  candidates; the float32 copy decides the order.
- **Steps 5–6 are the expensive extras.** They are off by default.

---

# Part E — glossary

| term | meaning here |
|---|---|
| **segment** | one immutable JSON file holding up to N docs + their vectors + its own cells. Written once; only `docs` and tombstones change. |
| **manifest** | `manifest.json` — the router table: one row per segment with its centroids. Lets a query choose segments without opening them. |
| **cell** | a cluster of rows inside one segment, with its centroid. IVF = "inverted file": cell → the rows in it. |
| **centroid** | the average direction of a cell. Routing = compare the query to centroids instead of to every vector. |
| **topCells** | how many cells per segment to actually scan. The speed/recall dial. |
| **IVF** | the index family: partition vectors into cells, probe only the nearest few. |
| **rescore** | re-scoring the best approximate candidates with the exact float32 vectors, so quantisation error never reaches the final ranking. |
| **int8 codes** | each vector component stored as one signed byte (4× smaller). |
| **1-bit codes** | each component stored as its sign bit (32× smaller); compared by Hamming distance. |
| **tombstone** | a deleted row's id in a `.del` file. Hides the row instantly; `compact` reclaims the space. |
| **recall@k** | of the true k nearest neighbours, how many the approximate search returned. 98 % recall@10 = it missed 2 of the 20 true neighbours across 2 queries. |
| **p50 / p95** | median and 95th-percentile latency. p50 is the typical query; p95 is the one your slowest users feel. |
| **BM25** | the classic keyword scoring function, used for the lexical half of hybrid search. |
| **MMR** | maximal marginal relevance — reorders results so they are not near-duplicates of each other. |

---

## How to read any number in this repository

`98 % recall@10 at 5.5 ms` means: over the test queries, 98 % of the true ten
nearest neighbours came back, and the median query took 5.5 ms. **A latency
without its recall is meaningless** — a search that returns nothing is
infinitely fast. Every table in `docs/BENCHMARKS.md` prints both, and
`bench/matrix.ts` refuses to report latency for an approximate run without
computing the exact ground truth first.
