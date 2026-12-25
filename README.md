# RagForge

**Docs site:** <https://chaudharyvivek1.github.io/RagForge/> — every markdown file in this repository, rendered as a website (`docs/`).

[![CI](https://github.com/chaudharyvivek1/RagForge/actions/workflows/ci.yml/badge.svg)](https://github.com/chaudharyvivek1/RagForge/actions/workflows/ci.yml)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![node: 20 | 22](https://img.shields.io/badge/node-20%20%7C%2022-brightgreen.svg)](package.json)
[![runtime deps: 0](https://img.shields.io/badge/runtime%20deps-0-brightgreen.svg)](package.json)
[![tests: 90](https://img.shields.io/badge/tests-90-brightgreen.svg)](docs/TESTING.md)
[![security policy](https://img.shields.io/badge/security-policy-blue.svg)](SECURITY.md)

A segmented vector database for RAG, in TypeScript. Data lives in plain JSON files on
disk; one Node process serves many concurrent queries on one port. Zero runtime
dependencies (Node's own `http`, `fs` and `worker_threads`).

Built for the shape you described: **a folder of JSON files, a router that decides
which files to open for a query, and math on top of what comes back.**

```
                      ┌──────────────────────────────────────────┐
   POST /search  ───► │ 1. embed query (or take your vector)     │
   {vector|text, k}   │ 2. route: score every segment's centroids│
                      │    -> pick segment files + cells         │
                      │ 3. scan only those rows (float32 dot)    │
                      │ 4. per-segment top-k, then merge         │
                      │ 5. fuse (vector + BM25) / MMR / filter   │
                      │ 6. hydrate docs, return hits + timings   │
                      └──────────────────────────────────────────┘
                             │            │            │
                        seg-0000.json  seg-0001.json  seg-0002.json
                        (docs + vectors + cells)
```

## Documentation

| document | what is in it |
|---|---|
| **README.md** (this file) | what it is, quick start, data format, architecture summary, limits |
| [docs/HOWTO.md](docs/HOWTO.md) | recipes: build an index from your embeddings, serve, query, sync, deploy, back up, troubleshoot |
| [docs/API.md](docs/API.md) | every endpoint, every search option, the filter and sort DSL, the library API, error table |
| [docs/IMPLEMENTATION.md](docs/IMPLEMENTATION.md) | file map, on-disk format, query pipeline, kernels, IVF build, write paths, invariants, how to extend |
| [docs/COMPARISON.md](docs/COMPARISON.md) | side-by-side tables: this engine vs other databases, every parameter vs every other parameter, ready-made configurations, step-by-step query flow, glossary |
| [docs/DURABILITY.md](docs/DURABILITY.md) | what survives a power cut or `kill -9`, the fsync chain, `cli repair`, backup folder + verified restore |
| [docs/SECURITY.md](docs/SECURITY.md) | tenant-bound keys, hashed keys, audit log, transport defaults, what is *not* covered, hardening checklist |
| [docs/AUDIT.md](docs/AUDIT.md) | response to three external reviews: each concern checked against the source and tests, what was already true, what was a real gap and what changed |
| [docs/TUNING.md](docs/TUNING.md) | which setting is optimal and the measurements behind it |
| [docs/BENCHMARKS.md](docs/BENCHMARKS.md) | generated tables: 4 data shapes, topCells × quantisation grid, rescore depth, per-feature cost |
| [docs/TESTING.md](docs/TESTING.md) | all 71 checks documented one by one, with what a failure would mean |

## Install

```bash
npm install ragforge-db      # the library and the `ragforge` CLI
npx ragforge --help
```

## Quick start

```bash
npm install          # typescript + @types/node only
npm run build

npm run demo         # writes ./data : 5000 docs, 128 dims, 5 segment files
npm run server       # http://localhost:8080

curl -s localhost:8080/health

curl -s localhost:8080/search \
  -H 'content-type: application/json' \
  -d '{"text":"invoice payment gst","k":5}'
```

Run the checks and the benchmark:

```bash
npm test                                    # 42 correctness checks (store, codes, workers, HTTP)
npm run test:prod                           # 48 adversarial checks: fuzz, races, crash, soak, index, tenant, lock, backup
npm run scale                               # build 400k vectors and measure load, RAM, latency
node dist/bench/bench.js --count 100000 --dim 128 --segments 10
```

## Data layout

```
data/
  manifest.json          router table: one entry per segment (rows, nlist, centroids)
  segments/
    seg-0000.json        docs + vectors + cells for one segment
    seg-0000.vec         optional float32 sidecar (little-endian, row-major)
    seg-0001.json
  trash/                 segments parked by `compact`
```

`manifest.json` is small and lets the router choose segments without opening them.
Each segment is self-contained: open it and you have everything needed to search it.

### Segment file format

```jsonc
{
  "id": "seg-0000",
  "version": 1,
  "dim": 128,
  "metric": "cosine",          // cosine | dot | euclidean
  "count": 10000,
  "normalized": true,          // vectors are already unit length (cosine)
  "cells": [                   // the segment's own coarse quantiser (IVF)
    { "c": [0.03, -0.11, ...], "ids": [0, 7, 19, ...] },   // centroid + local rows
    ...
  ],
  "vectors": [[0.01, ...], ...],  // omitted when "vectorsFile" is set
  "vectorsFile": "seg-0000.vec",  // float32 binary, 4 bytes per value
  "codesFile": "seg-0000.i8",     // int8 codes, 1 byte per value (optional)
  "quantScale": 0.0028,           // the float that code 127 stands for
  "bitsFile": "seg-0000.b1",      // 1-bit codes, 32 values per int32 (optional)
  "bitsPerRow": 4,                // int32 words per row in bitsFile
  "docs": [                       // parallel to vectors: docs[i] <-> vectors[i]
    { "id": "doc-0000001", "text": "invoice gst refund", "meta": { "lang": "en" } }
  ]
}
```

Write it by hand, by script, or with `cli ingest`. Vectors are optional in the sense
that a segment without `cells` still works: cells are rebuilt at load time.

`docs[].meta` is free-form JSON and is what `filter` queries match against.

## How a query runs

1. **Prepare.** Cosine metrics normalise the query once, so scoring is a bare dot
   product. (Everything stored was normalised at write time.)
2. **Route.** Score the query against every segment's centroids (a few thousand dot
   products, no I/O). Pick the segment files, then inside each pick the closest
   `topCells` cells. The union of their row ids is the scan list. This is the
   "which file do I look at next" step, and it is why a query touches ~8% of the
   corpus instead of 100%.
3. **Scan.** Rows are one contiguous `Float32Array` per segment, so scanning is
   linear memory reads with an unrolled dot product. A bounded min-heap keeps the
   top `k` per segment with zero allocation per row.
4. **Merge.** Candidates from all segments are merged.
5. **Math.** Optional hybrid fusion (vector score + BM25, both min-max normalised),
   optional MMR for diversity, metadata filters, `minScore`.
6. **Hydrate.** Docs are attached, timings returned.

## Filters, sorting, paging (portable by design)

Filters and sort specs are **plain JSON** — no builder objects, no server-side
state, no code to port. The same object works in an HTTP body, a queue message, a
config file or a function call, and `GET /filters` publishes the grammar so a
client can discover it at runtime. `POST /filters/validate` checks a spec without
running a query.

```json
{ "lang": "en" }
{ "year": { "$gte": 2020, "$lt": 2025 } }
{ "tags": { "$in": ["ai", "ml"] } }
{ "text": { "$regex": "^invoice", "$options": "i" } }
{ "meta.source.url": { "$startsWith": "https" } }
{ "$and": [ { "lang": "en" }, { "$or": [ { "year": 2024 }, { "pinned": true } ] } ] }
```

| group | operators |
|---|---|
| compare | `$eq $ne $gt $gte $lt $lte` (numbers, numeric strings, ISO dates) |
| membership | `$in $nin $all` |
| presence | `$exists $size $type` |
| text | `$regex` + `$options`, `$contains`, `$startsWith`, `$endsWith` |
| logical | `$and $or $nor $not` |

Fields are `id`, `text`, `meta`, or any meta key; dotted paths (`meta.a.b`) walk
into nested objects. Shorthands: `{"k": v}` is `$eq`, `{"k": [a, b]}` is `$in`.

Sorting takes a string, a list, or objects, and is validated before any scanning:

```json
"sort": "year:desc"
"sort": ["year:desc", "score:asc"]
"sort": [{ "field": "meta.year", "order": "desc" }]
```

Missing values always sort last in both directions, and ties break on `id`, so
pages never shuffle between requests. `offset` + `k` paginate both score-ranked
and sorted queries.

Projection trims the response: `"select": ["id", "text", "meta.lang"]` returns
only those fields (handy when payloads are big and the client only needs an id).

Cost of each on 100 000 × 128 dims (single process, k=10):

```
search (baseline)                 7.3 ms
search + filter                   9.1 ms    (+25%)
search + select                   7.1 ms    (+0%)
search + sort                     17.8 ms   (collects and orders the routed rows)
count with filter                 13.0 ms   (100k rows, no scoring)
```

Sorting is the expensive one because it must see every routed row rather than the
top-k. On a sorted query the vector score stops being the ranking key and
`timings.mode` still tells you which code path scanned.

## Delete and update

Segments are immutable, so deletes are **tombstones**: a small `seg-XXXX.del`
file listing dead rows. Nothing is rewritten, readers see the change on the next
request, and a restart keeps it. `POST /delete` takes ids or a filter:

```bash
curl -s localhost:8080/delete -H 'authorization: Bearer $KEY' \
  -d '{"filter": {"year": {"$lt": 2020}}}'
```

`compact` reclaims the space: it rewrites each segment without its dead rows
(and merges small segments while it is there). Run it on a schedule, or after a
large batch delete.

```bash
node dist/src/cli.js compact --dir data --min 5000     # purge tombstones + merge
node dist/src/cli.js compact --dir data --purge false  # merge only
```

`POST /update` changes payload (and `text`) without touching vectors — for a
different vector, upsert a new doc and delete the old one. A `null` value removes
a key: `{"ids": ["doc-1"], "meta": {"stale": null, "reviewed": true}}`.

## Quantisation (4x or 32x less vector memory)

The float32 copy is always written. On top of it a segment can carry a quantised
sidecar, which the scan uses for the coarse pass and then corrects by rescoring
the best candidates against the float32 copy.

| mode | file | bytes per 128-dim row | scan | recall |
|---|---|---|---|---|
| none | – | 512 | dot product | exact |
| `int8` (default) | `.i8` | 128 | integer dot | equal to float32 after rescoring |
| `binary` | `.b1` | 16 | Hamming + popcount | depends on your embeddings |

```bash
node dist/src/cli.js demo --out data --quantize int8     # default
node dist/src/cli.js demo --out data --quantize binary   # 32x smaller
node dist/src/cli.js demo --out data --quantize false    # float32 only
```

Per query: `{"vector": [...], "k": 10, "rescore": 128, "quantize": "auto"}`

- `quantize` — `auto` (default: use whatever codes the segment has), `binary`,
  `int8`, or `off` (force the exact float32 path).
- `rescore` — how many merged candidates get rescored exactly (default 128,
  clamped up to `k`; `0` disables rescoring). One pass over the merged list, so
  the cost does not grow with the number of segments a query touched.
  `timings.rescored` reports what actually ran, and `timings.mode` reports which
  path the coarse pass used.

The store rescoring step **drops** the candidates it did not rescore, on purpose:
a binary score (`dim - 2*hamming`) lives on a different scale from a cosine
score, so leaving approximate candidates in the list would let them outrank
exact ones.

### What the numbers say

Measured on this box, 100 000 × 128 dims, 10 segments, `k=10`, 20 out-of-
distribution queries (see "Measured" for the full run):

```
mode                  p50      recall@10
float32               6.05 ms    76.5%
int8 (no rescore)     6.13 ms    76.5%
int8 + rescore 128    6.39 ms    76.5%
binary (no rescore)   1.61 ms     5.0%
binary + rescore 128  2.04 ms     8.5%
```

- **int8 buys memory, not speed.** It halves nothing on the clock — the scan is
  bound by per-element work in V8, and `Int8Array` element access is actually
  *slower* per element than `Float32Array` (measured 0.86-0.89x). What it does
  buy is 4x less vector memory and disk for the codes, with identical results
  after rescoring. That is the right default: same answers, a quarter of the RAM.
- **binary buys speed, but only on friendly embeddings.** The Hamming scan is
  3.8x faster (1.61 ms vs 6.05 ms), but on this synthetic corpus the sign bits
  carry almost no ranking information at 128 dims, so recall collapsed to 5-8%.
  At 256 dims with tight clusters it recovered to 97% — equal to float32 — once
  the rescore pool was wide enough (2000). It is opt-in for that reason: it pays
  off on high-dimensional models with strong per-dimension sign structure, and
  only when you can afford a wide rescore. Measure on your own embeddings.

## HTTP API

One port, JSON in / JSON out, CORS open, keep-alive on, 1024 concurrent requests
before it returns 503.

| Method | Path | Body / query | Notes |
|---|---|---|---|
| GET | `/health` | – | liveness only, no store access |
| GET | `/ready` | – | `503` until segments are loaded (use for k8s probes) |
| GET | `/stats` | – | rows, live rows, deleted rows, bytes, load time, uptime |
| GET | `/segments` | – | the router table |
| GET | `/segment/:id` | `?offset=0&limit=20` | preview the docs in one segment |
| GET | `/metrics` | – | Prometheus text: requests, responses, queries, rows, uptime |
| GET | `/filters` | – | the filter + sort grammar, versioned |
| POST | `/filters/validate` | `{filter, sort?}` | `200 {valid:true}` or `400` with the exact path |
| POST | `/search` | `{vector?, text?, k, offset?, filter?, sort?, select?, ...}` | one query |
| POST | `/search/batch` | `{queries:[...], k}` | up to 4096 queries, one round trip |
| POST | `/count` | `{filter?}` | rows matching a filter, no scoring |
| POST | `/upsert` | `{docs:[...], vectors:[[...]], quantize?}` | appends a new segment |
| POST | `/update` | `{ids?|filter?, meta?, text?, replaceMeta?}` | payload update, no re-embed |
| POST | `/delete` | `{ids?|filter?}` | tombstones, reclaimed by `compact` |

`/search` options:

| Field | Default | Meaning |
|---|---|---|
| `vector` | – | query embedding; must be `dim` long |
| `text` | – | used for BM25, and for a hashed bag-of-words vector if `vector` is absent |
| `k` | 10 | hits to return (max 1000) |
| `topCells` | `max(2, 10% of nlist)` | cells scanned per segment — the recall/speed knob |
| `topSegments` | all | limit how many segment files to open |
| `exact` | false | ignore routing, scan everything (ground truth) |
| `hybrid` | 1 | weight of the vector score when `text` is present (0..1) |
| `mmr` | 0 | MMR lambda for diversity (0 = off) |
| `filter` | – | metadata filter object |
| `minScore` | – | drop hits below this score |
| `includeVectors` | false | echo candidate vectors |
| `quantize` | `auto` | `auto`, `binary`, `int8`, `off` — which codes to scan with |
| `rescore` | 128 | candidates rescored in float32 (clamped up to `k`, 0 = off) |
| `offset` | 0 | skip this many ranked hits |
| `sort` | – | `"year:desc"`, list of keys, or `[{field, order}]` |
| `sortLimit` | 20000 | rows collected for a sorted query; `truncated: true` when hit |
| `select` | – | keep only these doc fields |

Filters are plain JSON:

```json
{ "lang": "en" }
{ "year": { "$gte": 2020, "$lt": 2025 } }
{ "tags": { "$in": ["ai", "ml"] } }
{ "text": { "$contains": "invoice" } }
```

Response:

```json
{
  "hits": [
    { "id": "doc-0000001", "score": 0.93, "vectorScore": 0.93, "segment": "seg-0002",
      "doc": { "id": "doc-0000001", "text": "...", "meta": { "lang": "en" } } }
  ],
  "timings": { "route": 0.4, "scan": 5.1, "rescore": 0.3, "merge": 0.1, "total": 5.9,
               "scanned": 8086, "rescored": 128, "mode": "int8", "segmentsTouched": 10 },
  "k": 10
}
```

`timings.scanned` is the number that tells you whether your knobs are right.

## Durability and backups in one paragraph

Every write is `fsync → rename → fsync(dir)`, so a power cut cannot leave a
correctly named empty file — the failure mode that plain `rename` allows. That
costs about 3× write throughput (measured: ~2 300 docs/s with fsync, ~7 500
without; `--no-fsync` opts out for bulk loads). On startup stray temp files are
swept and a stale writer lock is taken over; `cli repair` quarantines a corrupt
segment instead of failing to boot. For backups, run the server with
`--backup-dir /mnt/backups --backup-interval-min 30 --backup-keep 14`: consistent
snapshots on a timer, pruned automatically, restorable with `cli restore` which
verifies the copy before touching your data. Details: `docs/DURABILITY.md`.

## Production

Everything here is one process with a JSON data directory. That is the whole
operational surface: back up a directory, run a process, watch one port.

### Keys, scopes, tenants, rate limits

```bash
RAGFORGE_KEYS='{"sk_live_abc":{"scope":"rw","rps":200,"name":"app","tenant":"acme"},
              "sk_dash":{"scope":"ro","rps":50,"name":"dashboard","tenant":"acme"}}' \
  node dist/src/server.js --dir /var/lib/ragforge --port 8080 --tenant-field tenant --require-auth
```

`tenant` on a key is the security-relevant part: the server injects that value into
every filter, so a client cannot read another tenant's rows by editing the request
body (it gets a 403). `--require-auth` refuses to start without keys, and CORS is
no longer a wildcard once keys are configured.

- `rw` can search, count, upsert, update, delete. `ro` can only read — writes get
  `403`.
- `rps` is a token bucket per key; over the limit returns `429` with
  `retry-after: 1`. `--rate-limit` sets the default for keys that omit it.
- No keys configured means **no auth** (development). Any key in the map turns
  auth on for every route except `OPTIONS`.
- Keys are compared in constant-ish time by map lookup and never logged: the
  access log prints `key` as the configured `name`, not the secret.

### Probes, metrics, logs

| what | how |
|---|---|
| liveness | `GET /health` — always 200 while the process is up |
| readiness | `GET /ready` — 503 until the manifest and segments are loaded |
| metrics | `GET /metrics` — Prometheus text (`ragforge_queries_total`, `ragforge_query_ms_total`, `ragforge_live_rows`, `ragforge_responses_total{status}`, …) |
| logs | one JSON line per request: `{ts, id, method, path, status, ms, key}` |
| tracing | send `x-request-id` and it is echoed back and logged |

`--no-log` (or `RAGFORGE_NO_LOG=1`) silences the access log when your proxy already
logs.

### Limits

| flag | env | default | meaning |
|---|---|---|---|
| `--max-body` | `RAGFORGE_MAX_BODY` | 64 MiB | request body cap → `413`-style error |
| `--max-inflight` | `RAGFORGE_MAX_INFLIGHT` | 1024 | concurrent requests, then `503` |
| `--workers` | `RAGFORGE_WORKERS` | 0 | segment shards across threads |
| `--cors` | `RAGFORGE_CORS` | `*` only when no keys | allowed origin |
| `--require-auth` | `RAGFORGE_REQUIRE_AUTH` | off | refuse to start without keys |
| `--tenant-field` | `RAGFORGE_TENANT_FIELD` | off | payload field that scopes every request |

### Deploy

```bash
docker compose up -d --build            # Dockerfile + docker-compose.yml included
sudo cp ragforge.service /etc/systemd/system/   # or bare metal: systemd unit included
```

The systemd unit runs unprivileged, with `ProtectSystem=strict`, a single
writable path (`/var/lib/ragforge`) and `MemoryMax` — set that to roughly your
vector bytes + 30% (the index lives in RAM). TLS is not implemented in-process;
terminate it at your proxy (nginx/caddy/ALB) and keep the app on a private
network.

### Backup, restore, upgrade

The data directory is the database:

```bash
# consistent snapshot while running: manifest.json is replaced atomically,
# segments are immutable, so a plain copy is safe
tar czf backup-$(date +%F).tgz -C /var/lib ragforge

# restore
systemctl stop ragforge && tar xzf backup-*.tgz -C /var/lib && systemctl start ragforge
```

- **Upgrade** = swap the binary, restart. The manifest carries `version`, and
  unknown fields are preserved.
- **Reindex from scratch** without downtime: build a second directory, start a
  second process on another port, flip the proxy, stop the first.
- **Rolling writes**: one writer per directory. Two processes upserting the same
  `data/` will race on `manifest.json` (readers are safe). Scale writes by
  giving each writer its own directory and querying both, or by upserting
  through a single writer.
- **Sizing**: RAM ≈ `rows × dim × (4 bytes + code bytes)`. 1M × 768 dims float32
  ≈ 3.1 GB, with int8 codes ≈ 3.9 GB. Disk ≈ the same. A 2-vCPU/4 GB box serves
  a few hundred thousand vectors comfortably; past that, shard by directory and
  put a router in front.

### Reliability notes

- A query never sees a half-written segment: segments are written once and the
  manifest is swapped with `rename(2)`.
- Deletes are tombstones, so they are instant and crash-safe; space comes back
  on `compact`.
- A crashed writer leaves a `*.tmp` file behind; it is ignored on load and can be
  deleted safely.
- `GET /ready` returning 503 is the only state where the process is up but
  cannot answer — use it, not `/health`, for load balancers.

## CLI

```bash
node dist/src/cli.js demo    --out data --count 5000 --dim 128 --segments 5 [--sidecar] [--quantize int8|binary|false] [--clusters 24] [--spread 0.35]
node dist/src/cli.js ingest  --in corpus.jsonl --out data [--batch 5000]
node dist/src/cli.js reindex --dir data
node dist/src/cli.js compact --dir data [--min 5000] [--purge false]
node dist/src/cli.js stats   --dir data [--workers 2]
node dist/src/cli.js search  --dir data --text "invoice payment" --k 5
node dist/src/cli.js count   --dir data --filter '{"lang":"en"}'
node dist/src/cli.js delete  --dir data --filter '{"year":{"$lt":2020}}'
```

`ingest` reads JSONL, one object per line: `{"id","text","vector":[...],"meta":{}}`.

Two flags that sound alike and are not: `--sidecar` puts the float32 vectors in a
`.vec` file instead of inline JSON, while `--quantize binary` writes 1-bit codes
to a `.b1` file. They are independent.

## Scaling

Segments are immutable and append-only. That is what makes reads cheap: no locks, no
in-place updates, no fragmentation, and a query never sees a half-written segment
(the manifest is replaced atomically with `rename`).

- **More data** → more segments. The router already handles hundreds; scanning cost
  is set by `topCells`, not by corpus size, until cells themselves get large.
- **Small segments** (after many upserts) → `cli compact` merges them and parks the
  originals in `data/trash/`.
- **More cores** → `--workers N` shards segments across worker threads. Each thread
  loads its own disjoint shard, so total memory is unchanged. The master keeps only
  docs, cell ids and centroids for routing.
- **More than one machine** → run one process per shard, each with its own `data/`
  subset, and fan out in front (nginx, or a 20-line router). Nothing here is
  stateful between queries.
- **Faster reads still** → the scan is memory-bandwidth bound. 8 000 rows × 128 dims
  = 4.1 MB per query. The two levers left are fewer rows (`topCells`) and fewer
  bytes per row: int8-quantised vectors would cut bandwidth 4× and then rescore the
  top 100 in float32. Not implemented yet — see Roadmap.

## Durability and backups in one paragraph

Every write is `fsync → rename → fsync(dir)`, so a power cut cannot leave a
correctly named empty file — the failure mode that plain `rename` allows. That
costs about 3× write throughput (measured: ~2 300 docs/s with fsync, ~7 500
without; `--no-fsync` opts out for bulk loads). On startup stray temp files are
swept and a stale writer lock is taken over; `cli repair` quarantines a corrupt
segment instead of failing to boot. For backups, run the server with
`--backup-dir /mnt/backups --backup-interval-min 30 --backup-keep 14`: consistent
snapshots on a timer, pruned automatically, restorable with `cli restore` which
verifies the copy before touching your data. Details: `docs/DURABILITY.md`.

## Production test

`npm run test:prod` is the suite that tries to break the thing. It is not a list
of happy paths — it compares the engine against an independent reference
implementation and hammers it with hostile input.

| block | what it does |
|---|---|
| differential filters | 300 randomly generated filters (nested `$and/$or/$nor/$not`, ranges, `$in`, `$regex`, `$contains`, `$exists`) — every count is compared with a from-scratch reference evaluator over the raw docs |
| differential sort | 40 random multi-key sorts compared against a reference sort; plus ISO-date ordering |
| pagination | every page of 7 must equal the same slice of one 40-row page, for score-ranked and sorted queries |
| adversarial | NaN/Infinity/zero vectors, wrong dims, 500-char regex, 40-deep filter nesting, unicode/emoji/300-char/quote-bearing ids, empty payloads |
| concurrency | 40 searches racing 5 upserts, a delete and an update; live-row accounting must still add up |
| worker parity | 7 query shapes on 2 threads must return byte-identical id lists to one process |
| http contract | status codes, CORS, request-id echo, 80 MB body, method not allowed, junk bodies on every route — **no input may produce a 500** |
| crash | `SIGKILL` a writer mid-flight, reopen: manifest parses, no segment is truncated |
| soak | 3 000 mixed operations, then RSS and row-accounting invariants |
| wave 2 | type confusion on every route, duplicate ids, empty store, fully-deleted store, 20 concurrent upserts, 5 concurrent deletes, restart parity |

90 checks total (48 here + 42 in `npm test`).

### Bugs it found (all fixed)

1. **Concurrent upserts corrupted the manifest.** Every write used the same temp
   name `<manifest>.json.<pid>.tmp`, so two in-flight upserts raced and the loser
   died with `ENOENT` on `rename`. Fixed with a unique temp name per write plus a
   per-directory write lock.
2. **Two upserts could allocate the same segment id.** `nextSegmentId` scans the
   directory, so parallel callers both picked `seg-0005` and one silently
   overwrote the other. Writes (`upsert`/`update`/`delete`) are now serialised
   through one queue per store.
3. **Pagination was not a prefix of the full page.** Page 2 of a query returned
   different rows than rows 6-10 of the same query asked in one call, because the
   quantised rescore depth depended on `k`. Depth is now independent of page size.
4. **NaN/Infinity vectors were silently accepted.** Every score became `NaN`, the
   heap rejected everything, and the query returned zero hits with a 200. Now
   rejected with `query vector contains a non-finite value at index 3`.
5. **A malformed filter was silently ignored.** `{"filter": []}` (or a string, or
   a number) returned *unfiltered* rows — in a multi-tenant index that leaks other
   tenants' data. Now a `400` with `filter: must be a JSON object`.
6. **Worker mode ignored tombstones** in `stats().deletedRows` and `count()`,
   because the master kept no `segs` map. The master now tracks the tombstone
   mask in both modes.

Reproduce any of them with `npm run test:prod`; each has a named check.

## Scale and limits

Measured with `npm run scale` (400 000 × 128 dims, 16 segments, this 2-vCPU box):

```
rows                 400 000
on disk              0.3 GB
load time            4.1 s      (fresh process, cold)
rss after load       0.8 GB     (float32 + int8 codes + 400k doc objects)
p50 / p95 (k=10)     23.7 ms / 34.8 ms
throughput           42 qps single process
rows scored / query  37 715     (9.4% of the corpus)
recall@10            100%       (against a full float32 scan)
bytes per vector     640        (512 float32 + 128 int8)
```

Latency grows with **rows scored**, not with corpus size — 400k rows cost 23 ms
because 9.4% of them are scanned, and `topCells` is the dial that trades that
against recall. Memory is roughly **4× the raw vector bytes**: 0.2 GB of vectors
becomes 0.8 GB of RSS, mostly the per-doc JS objects and JSON parsing. Dropping
the float32 copy (int8-only segments) removes a third of it.

What larger corpora would take at these settings:

```
              vector data   measured RSS (fresh process)
400k x 128      0.25 GB       0.8 GB      p50 23.7 ms
100k x 768      0.39 GB       1.2 GB      p50 24.0 ms
1M   x 128      ~0.6 GB       ~2 GB       not certified — see below

1e6 vectors     0.6 GB of vector data   ~2 GB RSS   ~1 node
1e8 vectors    59.6 GB                  ~30 nodes at 2 GB of vectors each
1e9 vectors   596.0 GB                  ~300 nodes
1e12 vectors  582.1 TB                  ~298 000 nodes
```

RSS runs about **4× the raw vector bytes** — one JS object per document plus JSON
parsing dominates, not the vectors. A 1M × 128 corpus was attempted twice on a
2 GB box and was OOM-killed both times (including at 64 dims, where the vectors are
only 256 MB), so **treat 1M as needing an 8 GB machine** until lazy loading lands.

### On "a trillion parameters"

Two different things get mixed up here, and the difference decides your
architecture:

- **Model parameters** (the weights of a 70B model) are not what a vector database
  stores. A 70B model is a 140 GB file you load into GPUs; it has nothing to do
  with vector search.
- **Embeddings** are what this stores: one vector per chunk of your corpus. A
  million documents chunked into 10 million passages at 768 dims is ~30 GB of
  float32 — comfortable on one box, and it answers in tens of milliseconds.

A trillion vectors at 768 dims is 3 PB in float32, or 768 TB in 1-bit codes, and
a query would have to skip ~99.99% of them to answer in 100 ms. That is a
distributed-systems problem (shard, replicate, route, rebuild), not something one
Node process should be asked to do — and at that scale you want an index family
built for disk residency (DiskANN-style), which is what Milvus and Qdrant do.

This design's honest operating range is **10⁵ – 10⁸ vectors per node**, and it
shards cleanly past that: one directory per shard, one process per shard, a
router in front. The README's "Scaling" section describes that layout.

## How it compares

Feature matrix, compiled from each project's public docs (early 2026 — check the
docs before you standardise on anything, these move).

| | ragforge | Qdrant | Weaviate | pgvector | Milvus | Chroma | Pinecone | LanceDB |
|---|---|---|---|---|---|---|---|---|
| runtime | Node, zero deps | Rust binary | Go binary | Postgres ext | Go/C++ cluster | Python/TS | SaaS | Rust/embedded |
| storage you can read | **JSON files** | binary | binary | Postgres | segment files | sqlite/duckdb | opaque | Lance columnar |
| ANN index | IVF cells per segment | HNSW | HNSW | HNSW / IVFFlat | IVF, HNSW, DiskANN | HNSW | proprietary | IVF-PQ, HNSW |
| quantisation | int8, 1-bit + rescore | scalar, binary, PQ | PQ, BQ, SQ | halfvec, bit | PQ, SQ, BQ | none | proprietary | PQ, SQ, BQ |
| hybrid BM25 + vector | yes (built in) | via sparse vectors | yes | SQL + tsvector | via sparse | no | sparse+dense | FTS |
| filter DSL | JSON, versioned | JSON | GraphQL `where` | SQL `WHERE` | expr | JSON `where` | JSON | SQL |
| sort by payload | yes | yes | yes | yes | limited | no | no | yes |
| delete / update | tombstones / payload | yes | yes | yes (ACID) | yes | yes | yes | yes |
| transactions | no | no | no | **yes** | no | no | no | no |
| distributed | no (shard by dir) | yes | yes | Postgres scaling | **yes** | no | managed | no |
| auth | API keys + scopes | key / cloud RBAC | key / OIDC | Postgres roles | RBAC | token | RBAC | enterprise |
| Prometheus metrics | yes | yes | yes | via exporter | yes | partial | via integration |
| ops surface | 1 process, 1 dir | server + cluster | server + cluster | your Postgres | cluster | 1 process | none | 1 process |

Where this design wins: **deployment and debuggability**. No service mesh, no
JVM, no native build step, no opaque segment format — `tar` the directory, `cat`
a segment, `git`-diff a manifest. Reads are fast because they are simple: one
contiguous array per segment, one dot product per row, a router that skips ~90%
of the corpus.

Where it loses, plainly: no distributed cluster, no GPU, no sparse vectors, no
product quantisation, no ACID transactions, and a much smaller ecosystem than
Qdrant or pgvector. If you need multi-node sharding with replication, or you want
to keep vectors inside Postgres so joins and transactions work, use those
projects instead.

### About "faster than the others"

No cross-engine benchmark was run for this README, and you should not trust one
that arrives without its recall numbers. A vector search is only comparable at
equal recall: an engine that scans 2% of the corpus is "faster" than one that
scans 20% and finds more.

To compare fairly on your own hardware: same corpus, same dims, same `k`, and
read the `recall@k` column that `bench/bench.js` prints next to the latency —
then match the recall before comparing milliseconds. The bench prints both
because they are one number, not two.

## Two kinds of index, two kinds of jump

| you want to jump to | index | how |
|---|---|---|
| a **vector** neighbourhood | IVF cells per segment | query → centroid scores → nearest cells → rows (`timings.route`) |
| a **payload** value | inverted index per segment (`.idx`) | `field: value` → posting list → rows, intersected with the cells (`timings.indexed`) |
| a **document by id** | id → row in the same `.idx` | `POST /lookup {ids}` — no scan, no vector work |

The payload index answers equality and `$in` (also inside `$and`); ranges,
`$regex` and `$or` fall back to a scan, correctly. Measured effect at
200 000 × 128: selective filters **1.6×** faster, `count` on a selective filter
**4.9×** faster, and a broad filter unchanged because the jump is skipped when it
would not pay for itself. `GET /index` tells you what is indexed in a running
server.

## What the measurements say (short version)

From `docs/TUNING.md`, measured at 200 000 × 128 against exact ground truth:

- **`topCells: 2` gives 98 % recall at 4.45 ms** — 3.2 % of the corpus scanned.
  That is the fastest configuration here; the cell router does the work.
- **int8 costs 25–40 % more time and buys 4× less vector memory.** It is a RAM
  decision, not a speed one: V8 has no SIMD int8 path, and `Int8Array` access is
  slower per element than `Float32Array`.
- **1-bit codes are 2× faster but only on friendly data** — 100 % recall on
  near-duplicates at 2.3 ms, 5 % on skewed vectors, and they need a deep rescore
  (512 candidates at 128 dims) to recover the rest.
- **Selective filters are free**: a 1 %-selective filter is *faster* than no
  filter (8.9 ms vs 13.3 ms) because failing rows are never scored.
- **Sort is the expensive feature** (55.9 ms, +320 %) — it must see every routed
  row. Hybrid is next (37.7 ms, +183 %).
- **Worker threads lose on a 2-vCPU SMT box** (43 vs 61 qps). Measure on your own
  hardware before enabling them.

## Measured on this machine

2 vCPU / 2 GB shared sandbox, Node 20.20.2. Synthetic clustered data (200 clusters,
spread 0.5), 100 000 rows × 128 dims in 10 segments. Your numbers will differ: this
box does a 128-dim dot product in about 0.66 µs, which is slow (a modern desktop core
is several times faster), so absolute latencies here are pessimistic.

```
build      100 000 rows -> 10 segments        17.0 s   (offline, once)
on-disk    80 MB (68 MB float32 sidecars + 12.5 MB int8 codes)
load       1 process  1.0 s         2 workers  1.7 s

recall@10 vs exact scan
  topCells   in-distribution   out-of-distribution*   rows scored   % corpus
       2          100.0%               45.0%              2 114        2.1%
       4          100.0%               61.0%              4 080        4.1%
       8          100.0%               73.0%              8 086        8.1%
      16          100.0%               84.5%             15 865       15.9%
      32          100.0%               95.5%             31 988       32.0%

latency, single process, sequential (k=10, ~8% of rows scanned)
  p50 7.3-7.6 ms   p95 9-15 ms   p99 16-23 ms   ~132-137 qps

quantisation A/B (same data, same queries, k=10)
  mode                  p50      recall@10
  float32               6.80 ms    76.5%
  int8, no rescore      7.17 ms    76.5%
  int8 + rescore 128    7.50 ms    76.5%

HTTP, 150-200 queries, concurrency 16 (client and server shared the 2 vCPUs)
  1 process     85-100 qps   p50 135-185 ms   p99 0.4-1.5 s
  2 workers     45-71 qps    p50 205-338 ms   p99 0.5-1.1 s

memory      rss ~596 MB for 49 MB of vectors + 12.5 MB of int8 codes
            (the rest is JSON parse and V8 overhead)

operations (same data, single process, k=10)
  search baseline          7.3 ms
  + filter                 9.1 ms   (+25%)
  + select                 7.1 ms   (+0%)
  + sort                  17.8 ms   (collects and orders the routed rows)
  count {lang:en}         13.0 ms   over 100 000 rows, no scoring
  delete by filter       115.0 ms   20 000 tombstones across 10 segments
```

\* "out-of-distribution" = the same queries with 0.5σ noise added and re-normalised.
It is the honest column: clean synthetic clusters are easy, real user queries are not.
Pick `topCells` from that column for your own data.

Three things worth knowing from these numbers:

- **In-distribution recall saturates at 100%**, because the synthetic clusters are
  well separated. Real embeddings are messier; run the recall table on your own data
  (`--count/--dim` plus your corpus) before trusting a `topCells` value.
- **HTTP latency under load is queueing, not slow queries.** At concurrency 16 on two
  vCPUs, p50 ≈ 16 × 7.5 ms. The 1 s p99 tails come from GC and CPU steal on a shared
  sandbox; measure on your own hardware before sizing anything from them.
- **Worker threads did not help on this box.** A 2-vCPU sandbox is two SMT siblings
  sharing one core's resources: a direct test of the same scan loop gave
  1 thread = 118 MFLOP/s, 2 threads = 128 MFLOP/s aggregate. On a machine with
  independent cores it should scale with N, but measure before you enable it.

## Roadmap

- WASM SIMD kernels (the scan is bound by JS per-element cost; a `i8x16`/`f32x4`
  kernel is the only route to a large speedup left on the table here)
- HNSW per segment once cells get large enough that cell scans dominate
- sparse vectors, for hybrid search without a separate lexical index
- background compaction (today `compact` is a CLI run, not a scheduled task)
- multi-process sharding with a router, so writes can scale past one directory

## Limitations

- Deletes are tombstones: they hide rows immediately but the bytes come back only
  when you run `compact`.
- `update` rewrites the segment's JSON to change payload, so it costs a file
  write per touched segment. Batch it; do not update on every request.
- One writer per data directory. Two processes upserting the same `data/` will race
  on the manifest (readers are safe).
- The built-in text embedder is a deterministic hashed bag-of-words, not a semantic
  model. Pass your own vectors in production; keep `text` for BM25.
- `mmr` needs candidate vectors, so it copies them (k×4 vectors per query).
- Quantised segments keep the float32 copy for rescoring, so RAM is 1.25x
  (int8) or 1.03x (binary) of float32, not 0.25x. Drop the `.vec` file by hand
  and the segment still works, but then nothing can be rescored and scores stay
  approximate (`timings.rescored` will be 0).
- No authentication unless you pass `--token` (then `Authorization: Bearer <token>`).

## Tests

`npm test` runs 42 checks against the real code paths, and `npm run test:prod`
adds 48 adversarial ones (90 total) — see "Production test" above: routing recall vs exact scan,
exact mode vs an independent brute-force implementation, filters, hybrid scoring, MMR,
text-only queries, inline-JSON vs binary sidecar parity, worker-mode parity with
single-process, upsert visibility, error messages, and every HTTP endpoint including
the 400 paths.

Quantisation gets its own set: the `.i8` and `.b1` files exist with the right size
and scale, int8 + rescore agrees with the float32 ranking, binary rescoring is
monotone and closes the gap at a wide pool, a codes-only segment (no float32 copy)
still answers, a rescore count below `k` still returns `k` hits, `quantize: 'off'`
forces the exact path, and upsert writes int8 by default / binary on request.

The query surface and the production surface are covered too: sort in both
directions with missing values last, offset paging that lines up with a single
larger page, stable sorted paging, `select` projection, `count` against a
brute-force count, `$and/$or/$not/$nor`, `$regex/$size/$type/$exists/$startsWith`,
rejection of a bad operator with its exact path, delete by id and by filter
(including across a reopen), payload update with null-removal, `401` without a
key, `403` for a read-only key on a write, `429` with `retry-after` under a rate
limit, and `/metrics`, `/ready`, `/filters`, `/filters/validate`.

## License

MIT — see [LICENSE](LICENSE). Copyright (c) 2026 Vivek Chaudhary.

If you would rather have a patent grant, Apache-2.0 is a drop-in replacement:
swap the `LICENSE` file and the `license` field in `package.json`. Nothing in the
code depends on either choice.

## Security

See [SECURITY.md](SECURITY.md) for how to report a vulnerability, and
[docs/SECURITY.md](docs/SECURITY.md) for what is enforced (tenant-bound keys,
hashed keys, scopes, rate limits, audit log), what is deliberately not covered
(encryption at rest, per-document ACLs), and a hardening checklist.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) — the seven invariants a change must keep,
where to touch what, and how to add a benchmark row. [CHANGELOG.md](CHANGELOG.md)
records what changed and why.
