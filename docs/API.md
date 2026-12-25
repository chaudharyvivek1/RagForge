# API reference

Two surfaces, one engine: an HTTP server and a TypeScript library. Everything the
HTTP API does is a method call on `VectorStore`; nothing is server-only.

- [HTTP endpoints](#http-endpoints)
- [Search options](#search-options)
- [Filter DSL](#filter-dsl)
- [Sort spec](#sort-spec)
- [Library API](#library-api)
- [Errors](#errors)

---

## HTTP endpoints

Base URL is whatever you passed to `--port` (default `8080`). All bodies are JSON.
Every response carries `x-request-id`; send your own and it is echoed back.

### GET /health

Liveness only — no store access, always 200 while the process is up.

```json
{ "ok": true, "uptimeMs": 184213, "requestId": "m2x9-4ab1" }
```

### GET /ready

Readiness. `503` until the manifest and segments are loaded. **Use this for load
balancers**, not `/health`.

```json
{ "ready": true, "segments": 16 }
```

### GET /stats

```json
{
  "dir": "/var/lib/ragforge", "dim": 128, "metric": "cosine",
  "segments": 16, "rows": 200000, "liveRows": 199480, "deletedRows": 520,
  "vectorBytes": 102400000, "codeBytes": 25600000, "quantizedSegments": 16,
  "binarySegments": 0, "segmentBytes": 158331904,
  "workers": 1, "workerRows": 200000, "loadMs": 2267.9, "uptimeMs": 184213,
  "perSegment": [{ "id": "seg-0000", "rows": 12500, "nlist": 64, "bytes": 9895744 }]
}
```

### GET /segments

The router table: id, path, rows, nlist, bytes, quantisation, creation time.

### GET /segment/:id?offset=0&limit=20

Preview the docs of one segment file. `limit` is capped at 200.

### GET /metrics

Prometheus text. Series: `ragforge_requests_total{route}`,
`ragforge_responses_total{status}`, `ragforge_queries_total`,
`ragforge_query_ms_total`, `ragforge_errors_total`, `ragforge_rows`,
`ragforge_live_rows`, `ragforge_segments`, `ragforge_uptime_seconds`.

### GET /filters

The filter and sort grammar, versioned (`filterVersion: 2`), so a client can
discover it at runtime instead of hard-coding it.

### POST /filters/validate

```json
{ "filter": { "$or": [{ "lang": "en" }] }, "sort": "year:desc" }
```

`200 {"valid":true,"filterVersion":2}` or `400` with the exact failing path.

### POST /search

```json
{
  "vector": [0.1, -0.2, ...],
  "k": 10,
  "offset": 0,
  "filter": { "lang": "en", "year": { "$gte": 2022 } },
  "sort": "year:desc",
  "select": ["id", "text", "meta.lang"],
  "hybrid": 0.7,
  "mmr": 0,
  "minScore": 0.2,
  "topCells": 4,
  "rescore": 32,
  "quantize": "auto"
}
```

Response:

```json
{
  "hits": [
    { "id": "doc-0000123", "score": 0.9312, "vectorScore": 0.9312,
      "segment": "seg-0003", "doc": { "id": "doc-0000123", "meta": { "lang": "en" } } }
  ],
  "timings": { "route": 0.4, "scan": 4.1, "rescore": 0.3, "merge": 0.05,
               "total": 4.85, "scanned": 6436, "rescored": 32,
               "mode": "int8", "segmentsTouched": 16 },
  "k": 10, "offset": 0, "truncated": false
}
```

`timings` is the diagnostic that matters: `scanned` tells you what the router
skipped, `mode` tells you which code path ran, `rescored` how many candidates
were repaired in float32, and `indexed` how many rows came from the payload index
instead of a scan.

### POST /search/batch

```json
{ "k": 5, "queries": [ { "vector": [...] }, { "text": "invoice", "filter": { "lang": "en" } } ] }
```

Up to 4 096 queries. Each entry takes the same options as `/search`; a top-level
`k` overrides all of them. Returns `{results, count, totalMs}`.

### GET /index

What the payload index can and cannot answer, plus the vector side:

```json
{ "payload": { "indexedFields": ["bucket","lang","score","topic","year"],
               "indexedSegments": 16, "segments": 16,
               "answerable": "equality and $in on an indexed field (including inside $and)",
               "notAnswerable": "range, $regex, $contains, $or, $nor, $not",
               "idLookup": true },
  "vector": { "index": "IVF cells per segment", "jump": "centroid -> cell -> rows" } }
```

### POST /lookup

Direct jump by document id — no vector work, no scan:

```json
{ "ids": ["doc-0000123", "doc-0000999"] }
```

Returns `{hits: [{id, doc, segment}], count, timingsMs}`. Deleted ids are skipped.
Max 10 000 ids per call.

### POST /count

```json
{ "filter": { "year": { "$gte": 2022 } } }
```

`{ "count": 84213, "timings": {...} }`. Counts live rows only (tombstones
excluded), without scoring anything.

### POST /upsert

```json
{
  "docs": [{ "id": "doc-1", "text": "…", "meta": { "lang": "en" } }],
  "vectors": [[0.1, -0.2, ...]],
  "quantize": "int8",
  "binary": true
}
```

Appends one new segment and returns `201 {segment}`. `quantize` is `int8`
(default), `binary`, or `false`. `binary` (boolean) controls whether the float32
vectors go to a `.vec` sidecar rather than inline JSON.

Constraints: one vector per doc, each exactly `dim` long, every doc needs a
string `id`, no NaN or Infinity.

### POST /update

```json
{ "ids": ["doc-1"], "meta": { "reviewed": true, "stale": null } }
{ "filter": { "year": 2019 }, "meta": { "archive": true }, "replaceMeta": false }
```

Merges into `meta` (a `null` value deletes the key), optionally replaces `text`.
Rewrites the affected segment files; it does **not** touch vectors, so it is not
a re-embed. Returns `{updated, segments, timingsMs}`.

### POST /delete

```json
{ "ids": ["doc-1", "doc-2"] }
{ "filter": { "year": { "$lt": 2020 } } }
```

Writes tombstones — instant, crash-safe, no segment rewrite. Returns
`{deleted, segments, timingsMs}`. Reclaim the space with `cli compact`.

---

## Search options

| field | type | default | meaning |
|---|---|---|---|
| `vector` | number[] | – | query embedding, must be `dim` long, finite |
| `text` | string | – | used for BM25; also the fallback vector if `vector` is absent |
| `k` | number | 10 | hits to return (HTTP caps at 1 000) |
| `offset` | number | 0 | skip this many ranked hits |
| `filter` | object | – | [filter DSL](#filter-dsl) |
| `sort` | string \| array | – | [sort spec](#sort-spec); replaces score ranking |
| `select` | string[] | – | project doc fields |
| `metric` | `cosine`\|`dot`\|`euclidean` | index metric | per-query override |
| `topCells` | number | 10 % of nlist | cells scanned per segment — the recall/speed dial |
| `topSegments` | number | all | limit how many segment files to open |
| `exact` | boolean | false | ignore routing, scan everything (ground truth) |
| `hybrid` | number | 1 | weight of the vector score when `text` is set (0..1) |
| `mmr` | number | 0 | MMR lambda for diversity (0 = off) |
| `minScore` | number | – | drop hits below this score |
| `includeVectors` | boolean | false | echo candidate vectors |
| `quantize` | `auto`\|`binary`\|`int8`\|`off` | auto | which codes to scan with |
| `rescore` | number | 32 (int8) / 512 (binary) | candidates repaired in float32; 0 = off |
| `sortLimit` | number | 20 000 | rows collected for a sorted query |

Notes that bite:

- `sort` makes the scan collect every routed row, so it costs ~4× a normal
  search. `truncated: true` means `sortLimit` cut it short.
- Pagination is prefix-stable while `offset + k <= rescore`. With
  `quantize: "off"` it is exact at any depth.
- `rescore` is clamped up to `k + offset`, so it can never starve the answer.
- Asking for `quantize: "binary"` on a segment that has only int8 codes falls
  back to the float32 path; `timings.mode` tells you what actually ran.

---

## Filter DSL

Plain JSON, version 2. Portable: the same object works over HTTP, in a config
file, in a queue message or as a library argument.

```json
{ "lang": "en" }                                   equality
{ "tags": ["ai", "ml"] }                           membership (shorthand for $in)
{ "year": { "$gte": 2020, "$lt": 2025 } }          range
{ "text": { "$regex": "^invoice", "$options": "i" } }
{ "meta.source.url": { "$startsWith": "https" } }  dotted path
{ "$and": [ {…}, { "$or": [ {…}, {…} ] } ] }       logical
{ "$not": { "lang": "hi" } }
```

| operator | argument | matches when |
|---|---|---|
| `$eq` `$ne` | any | equal / not equal (deep equality for objects and arrays) |
| `$gt` `$gte` `$lt` `$lte` | number, numeric string, ISO date | ordered comparison; dates compare as time |
| `$in` `$nin` | array | field (or any element of an array field) is in / not in the list |
| `$all` | array | array field contains every element |
| `$exists` | boolean | field present / absent |
| `$size` | integer | array field has exactly this length |
| `$type` | `string`\|`number`\|`boolean`\|`array`\|`object`\|`null` | field type |
| `$regex` + `$options` | string, flags `imsu` | pattern matches (patterns over 200 chars are refused) |
| `$contains` | string | case-insensitive substring, or exact element in an array |
| `$startsWith` `$endsWith` | string | prefix / suffix |
| `$and` `$or` `$nor` | array of filters | logical composition (non-empty) |
| `$not` | filter | negation |

Fields: `id`, `text`, `meta`, or any meta key. `meta.a.b` walks into nested
objects; a bare `a.b` is treated as a meta path too.

A malformed filter is a `400`, never "ignore it and return everything".

---

## Sort spec

```json
"sort": "year:desc"
"sort": ["year:desc", "score:asc"]
"sort": [{ "field": "meta.year", "order": "desc" }]
```

- Up to 8 keys.
- Missing values sort **last** in both directions.
- Ties break on `id`, so pages are stable between requests.
- Numbers compare numerically, ISO date strings as time, everything else as text.

---

## Library API

```ts
import { VectorStore } from 'ragforge-db';

const store = await VectorStore.open({ dir: 'data', workers: 0 });
const res = await store.search({ vector, k: 10, filter: { lang: 'en' } });
```

### `VectorStore.open(opts)`

| option | default | meaning |
|---|---|---|
| `dir` | – | data directory containing `manifest.json` |
| `workers` | 0 | shard segments across N threads (0 or 1 = single process) |
| `preload` | true | load segments at open (false = lazy, single-process only) |

### Methods

| method | returns | notes |
|---|---|---|
| `search(opts)` | `SearchResponse` | same options as the HTTP body |
| `searchMany(list)` | `SearchResponse[]` | parallel in worker mode, chunked otherwise |
| `count({filter})` | `{count, timings}` | live rows only |
| `upsert(docs, vectors, opts)` | `ManifestSegmentEntry` | serialised write, appends a segment |
| `update({ids?, filter?, meta?, text?, replaceMeta?})` | `{updated, segments, timingsMs}` | payload only |
| `delete({ids?, filter?})` | `{deleted, segments, timingsMs}` | tombstones |
| `peekSegment(id, offset, limit)` | `{entry, docs}` | read-only preview |
| `lookup(ids)` | `Hit[]` | direct id → doc jump, skips tombstones |
| `stats()` | object | rows, live/deleted, bytes, workers, load time |
| `close()` | void | terminates worker threads |

### Functions

| function | module | purpose |
|---|---|---|
| `writeSegment(input)` | `src/segment` | write one segment (docs + vectors + cells + codes) |
| `loadSegment(dir, entry)` | `src/segment` | read one segment into RAM |
| `buildIvf(data, count, dim, nlist)` | `src/segment` | k-means++ centroids + assignments |
| `readTombstones` / `writeTombstones` | `src/segment` | the `.del` mask |
| `rewriteSegmentDocs(dir, entry, fn)` | `src/segment` | atomic payload rewrite |
| `makeFilter(spec)` / `validateFilter(spec)` | `src/filter` | compile / check a filter (compiled filters are cached) |
| `buildMetaIndex` / `indexCandidates` / `serializeIndex` | `src/metaindex` | the payload index: build, plan a jump, persist |
| `parseSort(spec)` / `makeComparator(keys)` | `src/sort` | sort spec → comparator |
| `dotOff` / `l2SqOff` / `intDotOff` / `hammingOff` / `packBits` | `src/math` | the kernels |
| `TopK` / `minMax` / `mmrSelect` | `src/math` | ranking helpers |
| `hashEmbed(text, dim)` | `src/store` | deterministic bag-of-words stand-in embedder |

### Worker mode

`open({ workers: 2 })` gives each thread a disjoint shard. Memory stays flat
(each vector lives in exactly one thread). The master keeps docs, cell ids and
centroids for routing, and a rescore round-trip repairs quantised candidates on
the owning thread.

---

## Errors

| status | when | body |
|---|---|---|
| 400 | bad dims, non-finite vector, malformed filter/sort, missing fields, bad JSON | `{error, path?, requestId}` |
| 401 | missing or unknown API key (when keys are configured) | `{error: "unauthorized"}` |
| 403 | read-only key used on `/upsert`, `/update`, `/delete` | `{error: "this key is read-only"}` |
| 404 | unknown route or segment id | `{error}` |
| 405 | wrong method for a route | `{error}` |
| 429 | key exceeded its `rps` | `{error, rps}`, plus `retry-after: 1` |
| 500 | a bug — treat as a bug report, never as expected | `{error, requestId}` |
| 503 | store not ready, or more than `maxInflight` requests | `{error}` |

With `--tenant-field <field>` every read and write must carry that field in its
filter, and every upserted doc must have `meta.<field>`; otherwise `400`. That is
deliberate: a forgotten tenant filter is a data leak, not a typo.

Filter and sort errors carry `path` (`filter.year.$between`) so a client can
point at the offending field.
