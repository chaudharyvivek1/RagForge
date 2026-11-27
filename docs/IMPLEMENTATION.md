# Implementation

How the engine is built, why each choice was made, and where to touch it when you
extend it. Read `docs/API.md` first if you only want to use it.

- [File map](#file-map)
- [On-disk format](#on-disk-format)
- [The query pipeline](#the-query-pipeline)
- [The kernels, and why](#the-kernels-and-why)
- [Building an index (IVF)](#building-an-index-ivf)
- [Quantisation](#quantisation)
- [Writes, deletes, compaction](#writes-deletes-compaction)
- [Concurrency model](#concurrency-model)
- [Invariants](#invariants)
- [How to extend](#how-to-extend)

---

## File map

| file | lines | responsibility |
|---|---|---|
| `src/types.ts` | 215 | every shared type: segment file, manifest, search options, hits, timings |
| `src/math.ts` | 303 | kernels (`dotOff`, `l2SqOff`, `intDotOff`, `hammingOff`, `packBits`), `TopK`, `minMax`, `mmrSelect`, PRNG |
| `src/filter.ts` | 421 | filter DSL v2: validation, compilation, compiled-filter cache |
| `src/sort.ts` | 236 | sort spec parsing, value extraction, comparator |
| `src/lexical.ts` | 100 | tokenizer, inverted index, BM25 |
| `src/segment.ts` | 545 | segment read/write, IVF build, tombstones, payload rewrite |
| `src/scan.ts` | 220 | the scan: three scoring paths, candidate emission |
| `src/store.ts` | 960 | `VectorStore`: open, route, search, count, upsert, update, delete, rescore, stats |
| `src/pool.ts` | 348 | worker pool: sharding, scan fan-out, rescore round-trip |
| `src/worker.ts` | 152 | worker thread: loads its shard, scans, rescores, honours tombstones |
| `src/server.ts` | 639 | HTTP: routing, auth, rate limit, metrics, logging, config |
| `src/cli.ts` | 435 | demo / ingest / reindex / compact / stats / search / count / delete |
| `src/corpus.ts` | 90 | synthetic corpus for demos and tests |
| `bench/*.ts` | 959 | throughput bench, scale probe, matrix harness, data shapes |
| `test/*.ts` | 1630 | 42 feature checks + 29 adversarial checks |

No runtime dependencies. `typescript` and `@types/node` are dev-only.

## On-disk format

```
data/
  manifest.json          the router table
  segments/
    seg-0000.json        docs + cells (+ inline vectors)
    seg-0000.vec         float32 vectors, row-major, little-endian
    seg-0000.i8          int8 codes, 1 byte per value
    seg-0000.b1          1-bit codes, 32 values per int32
    seg-0000.del         tombstoned row ids
  trash/                 segments parked by compact
```

**manifest.json** — one entry per segment: `{id, path, count, dim, metric, nlist,
centroids, bytes, quantized, binary}`. The router only needs this file, so it can
choose segments without opening any of them. Replaced atomically via
`rename(2)`.

**seg-XXXX.json** — `{id, version, dim, metric, count, normalized, cells[],
docs[], vectors?|vectorsFile?, codesFile?, quantScale?, bitsFile?, bitsPerRow?}`.

- `cells[i] = {c: centroid, ids: [local row ids]}` — the segment's own coarse
  quantiser, so a segment is searchable on its own.
- `docs[i]` is parallel to `vectors[i]`. Vectors go to a sidecar when the segment
  is large (`binary: true` at write time).
- Every segment is immutable except for `docs` (payload updates) and `.del`
  (tombstones).

## The query pipeline

`VectorStore.search()` in `src/store.ts`, in order:

1. **`prepareQuery`** — validate dims and finiteness, normalise for cosine,
   reject an all-zero query. → `Float32Array`
2. **`plan`** — score the query against every segment's centroids (cosine, since
   centroids are unit length), keep the top `topSegments` (default: all), then
   inside each segment keep the closest `topCells` cells and merge their row ids
   into one `Int32Array`. Segments with ≤ 256 rows skip cell pruning.
3. **`scanPlan` → `scanOne`** (`src/scan.ts`) — walk the planned rows, skip
   tombstones and filter rejects *before* scoring, push scores into a bounded
   `TopK` sized `max(keep, rescore)`.
4. **`rescoreCands`** — one global pass: sort merged candidates by the coarse
   score, rescore the best `rescore` exactly against the float32 copy, and keep
   **only** the rescored ones (mixing scales lets approximate scores outrank
   exact ones).
5. **`finalize`** — optional hybrid fusion (min-max normalised), sort, optional
   MMR, `minScore`, `offset`, `k`, hydrate docs with optional projection.

Sorted queries take a different branch: `scanOne` collects every matching routed
row (`collect` mode), `compareValues` orders them by precomputed sort keys, then
`offset`/`k` slice the page.

## The kernels, and why

Measured on this box (128 dims, per row):

| kernel | time/row | note |
|---|---|---|
| float32 dot (`dotOff`) | ~0.66 µs | the default; best per-element throughput in V8 |
| int8 dot (`intDotOff`) | ~0.75 µs | 4× fewer bytes, but V8's `Int8Array` access is slower per element |
| 1-bit Hamming (`hammingOff`) | ~0.15 µs | 4 loads + 4 popcounts per 128 dims instead of 128 multiplies |

That ordering is why quantisation is a memory decision here, not a speed one: the
scan is bound by per-element work in JS, not by bytes read. The 1-bit path is
genuinely 4–5× faster because it does 32× fewer arithmetic operations, but its
ranking is coarse, so it needs a deep rescore.

`TopK` is a bounded min-heap over two preallocated typed arrays — no allocation
per row. `mmrSelect` runs over the candidate pool only, never the corpus.

## Building an index (IVF)

`buildIvf` in `src/segment.ts`:

1. k-means++ seeding on a random sample (`sampleCap` 4 000 rows, so build time
   stays linear for big segments).
2. 6 Lloyd iterations on that sample.
3. One assignment pass over all rows (`assignCells`).
4. Cells are stored as `{centroid, row ids}` inside the segment; centroids are
   also copied into the manifest for routing.

Default `nlist = clamp(round(sqrt(count)), 4, 256)`. Rationale: the routing cost
is `nlist × dim` per segment per query, and each probe scans `count / nlist` rows,
so `sqrt(count)` keeps both terms balanced. Measured effect of the cell budget is
in `docs/BENCHMARKS.md` — cost is linear in rows scored, recall saturates early.

## Quantisation

Written at build time, next to the float32 copy:

- **int8**: one global `quantScale = max|v| / 127` per segment; codes are
  `round(v / scale)`. A query is quantised with **its own** scale, so
  `dot ≈ intDot × scaleSegment × scaleQuery` — a single multiply, no clipping.
- **binary**: sign bits packed 32 per `int32`; the score is `dim − 2 × hamming`.

At query time `search()` packs the query once (`packBits` / `quantizeInt8`) and
`scanOne` picks the path per segment: binary if it has bits and the caller did not
ask for int8, else int8, else float32. Asking for codes a segment does not have
falls back to float32 — `timings.mode` always reports what ran.

Rescoring defaults follow the codes on disk: 32 candidates for int8, 512 for
1-bit, both measured (see `docs/TUNING.md`).

## Writes, deletes, compaction

- **upsert** — `enqueueWrite` serialises it, `nextSegmentId` allocates the id,
  `writeSegment` builds cells and codes, `writeManifest` swaps the manifest
  atomically. The queue is what stops two concurrent upserts from picking the
  same id or colliding on a temp file (both were real bugs; see
  `docs/TESTING.md`).
- **delete** — computes rows to kill, writes `seg-XXXX.del` (`{rows: [...]}`),
  updates the in-memory mask, and tells the owning worker thread. Nothing is
  rewritten, so a delete is O(rows touched) and crash-safe.
- **update** — `rewriteSegmentDocs` parses the segment, mutates `docs`, writes to
  a temp file and renames. Vectors are untouched; the BM25 index is dropped and
  rebuilt lazily.
- **compact** (`src/cli.ts`) — purges tombstoned rows segment by segment (and
  deletes a segment whose rows are all dead), then merges segments below
  `--min` rows into a new one, parking the originals in `data/trash/`.

## Concurrency model

One event loop per process. Everything CPU-bound (scan, sort, rescore) runs
synchronously inside a request handler, which is why one process saturates one
core and why `maxInflight` exists.

`--workers N` shards segments across threads: each thread loads a disjoint set
(so total RAM is unchanged), the master keeps docs + cell ids + centroids for
routing, and only the threads that own a routed segment receive the scan. The
rescore step is a second round-trip to the owning thread, so exact scores never
have to be computed in the master.

Writes are serialised per store (`writeQueue`), and manifest writes are serialised
per directory (`manifestLocks`) with a unique temp name per write.

## Invariants

Break one of these and the tests will tell you:

1. `rows − liveRows == deletedRows`, always.
2. A query never returns a row whose tombstone is set, in either execution mode.
3. `search({exact: true, quantize: 'off'})` equals brute force over the same docs.
4. Manifest entry `count` equals the segment file's `docs.length`.
5. A rescored candidate set is never mixed with un-rescored scores.
6. `rescore >= k + offset` (clamped), so the answer is never short.
7. Sort order is total: missing values last, ties broken by `id`.
8. A malformed filter is an error, never a pass-through.
9. Every write is atomic: temp file then `rename`.
10. Worker mode returns byte-identical id lists to single-process mode.

## How to extend

**A new filter operator** — `src/filter.ts`: add it to `OPS`, validate its
argument in `validateFilter`, compile it in `compileField`, then add it to the
reference evaluator in `test/production.ts` (`refMatch`) so the differential test
covers it. That test is the reason a new operator cannot silently disagree with
its documentation.

**A new metric** — `src/math.ts` (a kernel), `src/types.ts` (`Metric`),
`src/scan.ts` (`scoreRow` branch), `src/segment.ts` (normalisation at write time).
Then add a check to `test/smoke.ts` comparing against a brute-force implementation.

**A new code type** — `src/segment.ts` (write + load), `src/scan.ts` (a scoring
branch), `src/store.ts` (`quantize` mode selection and the rescore default), and a
row in the shapes benchmark. Expect to add a test for the "codes without a
float32 copy" path.

**A new endpoint** — `src/server.ts`: add it to `handle()`, to the `/help` map, to
the auth write-list if it mutates, and to `docs/API.md`. If it can fail on user
input, add it to the "no malformed body can produce a 500" list in
`test/production.ts`.

**A new storage backend** — everything goes through `LoadedSegment`
(`src/segment.ts`) and `ManifestSegmentEntry`. Implement `loadSegment` for your
format, keep `data`/`codes`/`bits`/`cells`/`docs` populated, and the rest of the
engine works unchanged.
