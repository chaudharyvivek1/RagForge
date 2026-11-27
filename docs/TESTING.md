# Testing

Three suites, 90 checks. All of them run the real code paths — the store, the
worker threads and the HTTP server — not stand-ins.

```bash
npm run build
npm test            # 42 checks: features, ~25 s
npm run test:prod   # 48 checks: fuzz, races, crash, soak, index, tenant, lock, backup, ~90 s
npm run bench       # throughput + recall at 100k (bench/bench.js)
npm run scale       # build 400k vectors, measure load/RAM/latency
```

Everything below is documented check by check: what it sets up, what it asserts,
and what a failure would mean. If you change the engine, these are the
invariants you must keep.

---

## `npm test` — test/smoke.ts (42 checks)

Sets up: 4 000 docs × 32 dims in 2 segments, plus a second copy written with a
float32 sidecar, plus int8 and 1-bit variants at 256 dims for the quantisation
block.

### Search core

| # | check | asserts | a failure means |
|---|---|---|---|
| 1 | returns k hits, sorted, from the right shape | exactly `k` hits, scores non-increasing, every hit has a doc, `scanned < COUNT` | ranking is broken, or the router scanned the whole corpus |
| 2 | IVF routing recall@10 ≥ 0.9 against exact scan | recall over 25 queries | the cell router loses neighbours |
| 3 | exact mode matches brute force dot product | `exact: true` equals an independent brute-force top-5 | the scan or the heap is wrong |
| 4 | metadata filter is applied | every hit has `meta.lang === 'en'` | filter leaks rows |
| 5 | range filter + `$in` work | `year >= 2023` and `topic ∈ {1,2,3}` hold for all hits | comparison operators are broken |
| 6 | hybrid vector+BM25 returns both scores | every hit carries `lexicalScore`, some are > 0 | the lexical pass is not running |
| 7 | MMR keeps results diverse | average pairwise similarity drops vs plain top-k | MMR is a no-op |
| 8 | text-only query works through the hashed embedder | 5 hits for a text query with no vector | the fallback embedder is broken |
| 9 | inline-JSON and binary sidecar give identical results | same ids from both storage forms | the loader mishandles one form |
| 10 | worker-thread mode returns the same ids as single process | 6 queries, identical id lists | the pool loses or reorders candidates |
| 11 | upsert appends a searchable segment | `rows` grows by 50, new docs are findable | writes are not visible to reads |
| 12 | bad query is rejected with a clear message | `/dims/` and "needs vector or text" | validation is missing |

### Quantisation

| # | check | asserts |
|---|---|---|
| 13 | int8 codes exist on disk and in the manifest | `.i8` file size is a multiple of dim, `quantScale > 0`, `quantizedSegments == segments` |
| 14 | 1-bit codes exist on disk and in the manifest | `.b1` size is exactly `rows × ceil(dim/32) × 4` |
| 15 | int8 + rescore agrees with the float32 path | ≥ 90 % id overlap, `timings.mode` is `int8`, something was rescored |
| 16 | binary + rescore stays close to the float32 ranking | recall is monotone in rescore depth, wide rescore lands within 10 points of float32 |
| 17 | a codes-only segment still answers queries | deleting the `.vec` copy leaves search working, `rescored: 0` |
| 18 | upsert writes codes (int8 by default, binary on request) | `.i8` / `.b1` written with the right size |
| 19 | a rescore count below k still fills the answer | `rescore: 3` with `k: 10` returns 10 hits |
| 20 | `quantize: 'off'` forces the exact path | `mode: float32`, `rescored: 0` |

### HTTP

| # | check | asserts |
|---|---|---|
| 21 | GET /health, /segments, /segment/:id | 200s, correct shapes, `limit=3` returns 3 docs |
| 22 | POST /search | 200, 3 hits |
| 23 | POST /search/batch answers every query | 12 queries in, 12 result sets out, 4 hits each |
| 24 | POST /upsert then find the new doc | 201, and the doc is findable by filter |
| 25 | POST /search with a bad vector returns 400 | wrong dims → 400, not 500 |

### Query surface

| # | check | asserts |
|---|---|---|
| 26 | sort by a field, both directions | `year:desc` and `year:asc` are monotone |
| 27 | missing sort values go last in both directions | absent field never sorts first |
| 28 | offset paginates without overlap or gaps | page(0,5) + page(5,5) equals one page of 10 |
| 29 | sorted pagination is stable across pages | no id repeats between pages |
| 30 | select returns only the requested fields | `text` absent, exactly one meta key |
| 31 | count matches a brute-force count | 4 000 rows with a `year`, unfiltered ≥ corpus |
| 32 | `$and` / `$or` / `$not` / `$nor` compose | counts are arithmetically consistent |
| 33 | `$regex`, `$size`, `$all`, `$type`, `$exists`, `$startsWith` | each operator returns what it should |
| 34 | bad filters are rejected with the exact path | error text contains `filter.year.$between` |
| 35 | delete by id hides rows from search and stats | `liveRows` drops by 50, hits vanish |
| 36 | tombstones survive a reopen | a fresh `open()` still hides them |
| 37 | update merges meta and removes null keys | `flagged: true` appears, `year: null` removes the key |
| 38 | delete by filter removes the updated rows | count returns 0 |
| 39 | no key is 401, read-only key cannot write | 401 / 200 / 403 / 401 matrix |
| 40 | rate limit returns 429 with `retry-after` | `rps: 1` trips on the second call |
| 41 | /metrics, /ready, /filters answer | Prometheus text, `ready: true`, `filterVersion: 2` |
| 42 | sorted + projected search over HTTP | 3 hits, no `text`, numeric `meta.score` |

---

## `npm run test:prod` — test/production.ts (48 checks)

Sets up: 3 000 docs × 64 dims, 3 segments, int8 codes, plus a from-scratch
reference implementation of the filter and sort semantics written independently
of `src/`.

### Differential (the important ones)

| # | check | what it does | a failure means |
|---|---|---|---|
| 1 | 300 random filters match the reference count | generates nested random filters, compares `count()` with a reference evaluator over the raw docs | the DSL and the documented semantics disagree |
| 2 | search honours every random filter | 60 filtered searches, every hit re-checked against the reference | results leak past their filter |
| 3 | 40 random multi-key sorts match the reference order | compares top-30 ids with a reference sort | the comparator is wrong |
| 4 | ISO date strings sort chronologically | `2024-02-01` before `2024-10-05` | dates compare as text |

### Pagination

| # | check | asserts |
|---|---|---|
| 5 | every page equals the same slice of one big page | 6 pages of 7 reproduce a 40-row page exactly, for score and sorted modes |
| 6 | offset past the end returns an empty page | no error, `offset` echoed |

### Adversarial

| # | check | asserts |
|---|---|---|
| 7 | NaN and Infinity vectors are rejected | `/finite/` error, not zero hits |
| 8 | wrong dimension and empty vector are rejected | 400-class errors |
| 9 | regex bomb and absurd filters are refused | 500-char pattern rejected; 40-deep nesting still answers |
| 10 | unicode, very long and duplicate-looking ids survive | Hindi, emoji, 300-char, quote-bearing ids round-trip; `$contains` on a quote works |
| 11 | empty and null-ish payloads are handled | docs without text/meta still searchable |

### Concurrency, workers, HTTP

| # | check | asserts |
|---|---|---|
| 12 | searches racing upserts, deletes and updates stay consistent | 48 concurrent ops, none rejected, live rows exactly `before + 100 - 20` |
| 13 | two threads return the same ids as one process | 7 query shapes identical |
| 14 | worker mode reports the same deleted-row accounting | `deletedRows` and `count()` agree with single-process |
| 15 | status codes and headers are what a client expects | 404/405/400/204, CORS header, `x-request-id` echoed |
| 16 | oversized body is refused without killing the server | 80 MB body → 4xx or dropped connection, `/health` still 200 |
| 17 | upsert rejects a wrong-dimension vector and a missing id | 400 |
| 18 | batch search rejects junk but serves a real batch | 400 for `[]` and a string, 200 for a real batch |
| 19 | delete + update validate their bodies | 400 for empty/unknown operators, 200 for a no-op filter |

### Crash and soak

| # | check | asserts |
|---|---|---|
| 20 | SIGKILL during writes leaves a loadable database | after `kill -9` mid-upsert: manifest parses, every segment's doc count matches the manifest, search works |
| 21 | 3 000 mixed operations keep the invariants | RSS growth < 400 MB, `liveRows <= rows`, `rows - liveRows == deletedRows` |

### Wave 2

| # | check | asserts |
|---|---|---|
| 22 | no malformed body can produce a 500 | 115 hostile requests across 5 routes, every status < 500 |
| 23 | a malformed filter is refused, never silently ignored | `[]`, `"lang=en"`, `42` → 400 with a `filter` path (this was a tenant-leak bug) |
| 24 | duplicate ids behave consistently everywhere | both copies stored, found, updated, deleted; delete is idempotent |
| 25 | an empty store answers instead of throwing | 0 hits, 0 rows, first upsert works |
| 26 | deleting everything leaves a consistent store | 0 live rows, sorted search empty, accounting exact |
| 27 | 20 concurrent upserts all land in the manifest | 20 unique ids, 20 new segments, every file matches its manifest entry |
| 28 | concurrent deletes on one segment do not lose tombstones | sum of deletes equals `deletedRows` after 5 parallel deletes |
| 29 | a restart preserves counts, tombstones and search results | identical stats and ids after reopen |

---

### Wave 3 — payload index and tenant isolation

| # | check | asserts |
|---|---|---|
| 30 | the payload index is written, listed and answerable | `.idx` sidecar exists, `lang`/`year` are indexed, the id index has one entry per doc, the manifest lists the fields |
| 31 | a filtered search jumps through the index, and finds exactly the right rows | the returned id set equals the reference filter's set, and `timings.indexed > 0` |
| 32 | indexed and non-indexed filters agree | an indexed `{lang, year range}` count equals the reference; a range-only filter still scans and is still correct |
| 33 | lookup jumps straight to docs by id | two real ids resolve to the right docs and segments, a missing id is skipped, 50 ids work, an empty list returns nothing |
| 34 | lookup respects tombstones | a deleted id is not returned |
| 35 | update refreshes the payload index | after `update`, a filter on the new field finds exactly the updated rows |
| 36 | tenant isolation is enforced, not just documented | upsert without the tenant field → 400; unscoped search/count/delete → 400; scoped search returns only that tenant's doc; the first upsert over HTTP works (this was a bug) |

### Wave 4 — key-bound tenants, writer lock, secure defaults

| # | check | asserts |
|---|---|---|
| 37 | a client cannot widen its tenant by editing the filter | a key bound to `acme` gets its tenant injected, gets 403 asking for `globex` (search, count and lookup), and its upsert stamps `acme`; a read-only key cannot write; a doc claiming another tenant is 403 |
| 38 | a second writer is refused by the lock | in-process second store, a spawned second process, and a successful open after release; readers are never blocked |
| 39 | the server refuses to start without keys when asked | `--require-auth` with no keys throws at startup |
| 40 | CORS is not a wildcard once keys are configured | no `access-control-allow-origin` header on a keyed server, and the lock is released when the server closes |

### Wave 5 — durability, backups, hashed keys, audit log

| # | check | asserts |
|---|---|---|
| 41 | a durable write leaves no temp file and survives a re-read | content matches, no `.tmp` left behind |
| 42 | recovery sweeps temp files from an interrupted write | two planted `.tmp` files removed, the directory still opens and answers |
| 43 | backup + restore round-trips the whole database | snapshot verifies; the restored copy has identical rows, live/deleted counts, segment count and search results, including a tombstone |
| 44 | restore refuses to overwrite without `--force` | `not empty` error, then succeeds with force |
| 45 | retention keeps only the newest snapshots | 4 snapshots, keep 2, the two oldest are gone |
| 46 | a corrupted segment is quarantined by repair | verify reports it as unreadable; repair keeps 1, quarantines 1, the manifest is rebuilt, the survivor answers |
| 47 | hashed API keys authenticate without storing the secret | `sha256:<hex>` key accepts the plaintext token, a near-miss token is 401, no token is 401 |
| 48 | the audit log records writes and refusals | upsert/delete/auth_failed lines with the tenant, and the raw key never appears |

## Benchmark suites

| command | what it measures |
|---|---|
| `npm run bench` | 100k × 128: build, load, recall sweep, quantisation A/B, latency, HTTP throughput, memory |
| `node dist/bench/eval.js --dir data --queries eval.jsonl` | retrieval quality on your own queries: recall@k, MRR, nDCG, weakest queries |
| `npm run scale` | 400k × 128: cold load, RSS, p50/p95, recall, bytes per vector, extrapolation to 1e6…1e12 |
| `node dist/bench/matrix.js --phase sweep --rows 200000 --dim 128 --shape clustered` | topCells × quantisation grid with recall and rescore depth |
| `--phase features` | every API operation with p50/p95/qps |
| `--phase shapes` | the same settings on four different data distributions |
| `--report` | regenerates `docs/BENCHMARKS.md` from `bench/results.json` |

Results and the recommended settings derived from them: `docs/BENCHMARKS.md` and
`docs/TUNING.md`.

## What is not covered

- **Multi-process writers.** One writer per directory is the documented contract;
  nothing here tests two processes upserting the same directory.
- **`compact` under load.** The CLI is tested manually (`delete` → `compact
  --purge` → `stats`), not in the suite, because it rewrites segments a live
  process may be serving.
- **Disk-full and permission errors.** Not simulated.
- **Very long uptimes.** The soak is 3 000 operations, not days.
