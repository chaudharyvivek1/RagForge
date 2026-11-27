# Response to the review

A review of `docs/COMPARISON.md` rated the engine 8.0/10 and listed nine concerns,
explicitly as "audit requirements, not confirmed bugs — the comparison document
does not provide enough implementation detail to verify them". This file answers
each one against the actual source and tests: what was already true, what was a
real gap, and what changed.

Two of the nine were genuine gaps. One of those was the most serious item on the
list (tenant isolation). Both are now implemented, tested and documented.

## Where the review was right

| # | concern | priority given | verdict |
|---|---|---|---|
| 1 | crash during segment/manifest writes | critical | **already implemented** — atomic rename + unique temp + per-directory lock; covered by a `SIGKILL` test |
| 2 | concurrent writes | critical | **already implemented** — one write queue per store; covered by 20-parallel-upsert and 5-parallel-delete tests |
| 3 | company data isolation | critical | **real gap → now fixed** — `--tenant-field` makes an unscoped query a 400 |
| 4 | memory usage (lazy load / mmap) | high | **still a gap** — everything is resident; the trade is documented, not removed |
| 5 | incremental indexing | high | **partially there** — upsert appends a segment; k-means per segment is the cost |
| 6 | backup / consistent snapshots | high | **was documented but untested → now `cli snapshot` + `cli verify`** |
| 7 | search quality on real queries | high | **real gap → now `bench/eval.ts`** (recall@k, MRR, nDCG) |
| 8 | sorting cost | medium | **still a gap** — 4× a normal search; precomputed keys already halved it |
| 9 | background compaction | medium | **still a gap** — `compact` is a CLI run, not a scheduler |

Plus two smaller corrections the review made that were fair:

- **"int8 keeps float32 copies, so it is not a full 4× memory reduction."** Correct,
  and the comparison table was ambiguous. It now says 4× on the *codes*, and
  states total resident memory (1.25× float32) explicitly.
- **"807 MB RSS for 200k × 128 is worth attention."** Correct. The breakdown:
  0.2 GB of vectors, 0.05 GB of codes, the rest is one JS object per document plus
  JSON parsing. Documented in `docs/TUNING.md` §7.

## The one thing the review could not see: metadata indexing

Its concern list is about reliability and scale, not about *how a filter finds
rows*. That is where the engine was weakest, and it is now fixed.

Before: a filter was evaluated row by row over every row the vector router
touched. That is why the comparison showed filters costing +15 % to +54 %.

Now each segment carries a payload index (`.idx` sidecar): field → value → row
ids, plus doc id → row. A query with an equality term jumps straight to the
matching rows and intersects them with the cells the vector router picked:

| filter | without index | with index | |
|---|---|---|---|
| `{year: 2019, bucket: 2}` (3.6 % selective) | 8.61 ms | **5.34 ms** | 1.6× |
| `{lang: "hi"}` (20 %) | 11.41 ms | **7.95 ms** | 1.4× |
| `{lang: "en"}` (80 %) | 16.44 ms | 16.08 ms | jump skipped on purpose |
| `count {year: 2019, bucket: 2}` | 33.25 ms | **6.82 ms** | 4.9× |

Measured at 200 000 × 128 with 16 segments, 40 queries per row. The jump is
skipped when the posting list is most of the segment, because building the
intersection would cost more than the predicate it replaces — that estimate is
in `src/scan.ts`.

Two bugs were found while building it, both caught by the new tests:

1. **The intersection silently dropped rows.** Cell row lists are a concatenation
   of per-cell id lists, so they are not globally sorted, and a merge
   intersection on unsorted input returns a wrong subset (123 rows instead of
   676). Fixed by intersecting with a membership set instead of a merge.
2. **The first segment could not be created over HTTP.** `/upsert` used
   `store.manifest.dim` and never read `body.dim`, so an empty store answered
   `expected 0 floats`. Fixed; the test asserts the 201.

## Tenant isolation, concretely

The review called this critical for an HR/payroll RAG. "Remember to filter by
tenant" is not a control; a forgotten filter returns every company's documents.

```bash
node dist/src/server.js --dir data --tenant-field tenant
```

With that flag:

- `POST /search`, `/count`, `/update`, `/delete` return **400** unless the filter
  contains the tenant field.
- `POST /search/batch` checks every query in the batch, not just the first.
- `POST /upsert` returns **400** if any doc lacks `meta.tenant`.
- `POST /lookup` returns only docs whose tenant matches the request's `tenant`.

Test: `tenant isolation is enforced, not just documented` in
`test/production.ts` — it asserts the 400s, the scoped 200s, and that one
tenant's search never returns the other's document.

This is defence against mistakes, not a replacement for per-document ACLs: for
"this employee may read this document", store an ACL list in the payload and
filter on it (`{"acl": {"$in": [userId, "everyone"]}}`), which the payload index
answers directly.

## Evaluation on real queries

`bench/eval.ts` reads a JSONL of real questions with the documents that should
come back and reports the three RAG metrics:

```bash
node dist/bench/eval.js --dir data --queries eval.jsonl --k 10 --sweep 2,4,8
```

```
  config                       recall@10    MRR    nDCG@10
  default (int8 + rescore)       100.0%  1.000  100.0%
  float32 exact path             100.0%  1.000  100.0%
  topCells=2                     100.0%  1.000  100.0%
```

and it prints the weakest queries with what they actually returned, which is the
part that tells you whether the problem is the index or the embedding model.

The fixture above is a self-consistency check (each query is a stored document's
own vector). Real numbers need real questions — that is the point of the tool.

## Where I disagree with the review

- **"Production readiness 6.5/10, reliability evidence 5/10."** The rating is fair
  *for a document*, and the review says so. The code has had crash, concurrency,
  fuzz and soak tests since v1.1 — 78 checks now. The missing evidence was in the
  comparison file, not in the engine. `docs/TESTING.md` closes that gap.
- **"Chunking, embedding generation, ingestion, cross-encoder reranking: not
  established."** Correct, and intentional — those belong to the application, not
  to a vector store. What a database owes you is storage, retrieval, filtering and
  a stable API. `docs/HOWTO.md` shows the ingestion path with a real embedding
  model; reranking is two lines around the response.
- **"Memory: lazy loading or mmap."** A fair ask, and the honest answer is that it
  is a different storage engine (mmap + no per-doc JS objects). The cheap half of
  it is already here: 1-bit codes, and you can delete the float32 copy to halve
  RAM at the cost of exact rescoring.

## Still open, in priority order

1. **Lazy / mmap segment loading** — the only way to serve a corpus larger than
   RAM. Biggest remaining item.
2. **Background compaction** — a timer in the server, not just the CLI.
3. **Sort without collecting every row** — a bounded heap by sort key instead of
   sorting the whole routed set (55.9 ms → maybe 15 ms).
4. **Incremental cell assignment** — appending to an existing segment's cells
   instead of rebuilding a whole segment per upsert.
5. **Replication** — out of scope for one process; the answer is "one directory
   per shard, a router in front", which is a deployment, not a feature.

## How to check any claim here

```bash
npm run build
npm test             # 42 feature checks
npm run test:prod    # 36 adversarial checks (includes the index + tenant tests)
node dist/src/cli.js verify --dir data          # integrity: files, counts, indexes
node dist/src/cli.js snapshot --dir data --out snap
node dist/bench/eval.js --dir data --queries eval.jsonl
```

`cli verify` is new: it checks that every file the manifest promises exists, that
each segment's doc count matches the manifest, that sidecar sizes are exactly
`rows × dim × bytes`, that every payload-index posting points at a real row, and
that the id index has one entry per doc.

---

# Second review

A follow-up review of the README, AUDIT and COMPARISON raised five issues. Three
were right and are now fixed; one is a documentation error that is now corrected
with measurements; one is a measurement the box cannot produce, and the failure
itself is the answer.

## Critical 1 — "the tenant comes from the client, so a client can change it" (fixed)

Correct, and the most serious item. Requiring a tenant filter only stops the
*forgotten* filter; it does nothing against a caller who writes
`{"filter":{"tenant":"COMPANY_B"}}`.

The tenant is now bound to the API key:

```bash
RAGFORGE_KEYS='{"sk_acme":{"scope":"rw","tenant":"acme"},
              "sk_globex":{"scope":"rw","tenant":"globex"}}' \
  node dist/src/server.js --dir data --tenant-field tenant
```

- The server **injects** the key's tenant into every filter: search, batch,
  count, update, delete. The client never names it.
- A request that names a *different* tenant gets **403**, not a silent rewrite —
  silent rewriting hides bugs; a 403 surfaces them.
- `/lookup` returns only docs of the key's tenant, whatever `tenant` the body says.
- `/upsert` stamps the key's tenant onto every doc, and a doc claiming another
  tenant is refused with 403.
- A key with no tenant bound still has to supply the filter itself, and the
  server prints a warning at startup naming that key.

Test: `a client cannot widen its tenant by editing the filter` — it upserts as
acme, then tries to search, count and look up as globex and asserts 403 / empty.

Residual risk, stated plainly: this is authorisation by key, not per-document
ACLs. For "this employee may read this document", store the ACL in the payload and
filter on it (`{"acl":{"$in":[userId,"everyone"]}}`) — the payload index answers
that directly. A user-supplied tenant is still trusted when the key has none bound
(that is the documented "trusted backend" mode).

## Critical 2 — "a plain directory copy is not consistent" (fixed)

Correct: `update` rewrites a segment's JSON, deletes write `.del`, and indexes are
separate sidecars, so a copy that overlaps a write can mix two moments.

`cli snapshot` now:

1. reads the manifest, copies only the files it references,
2. **re-reads the manifest** — if `updatedAt` moved, a write landed during the copy
   and it retries (default 3 attempts),
3. verifies the copy: every segment's doc count matches, every `.vec` is exactly
   `rows × dim × 4` bytes, every `.idx` referenced was copied.

It prints whether the copy was stable on the first attempt or needed a retry, and
exits non-zero if it could not get a stable one. `cli verify` then checks the
snapshot independently.

## High 3 — "the 1M memory estimate is data size, not RSS" (corrected, measured)

Correct, the README's table conflated the two. Measured RSS, fresh process:

| corpus | vectors | int8 codes | measured RSS | p50 |
|---|---|---|---|---|
| 400 000 × 128 | 0.20 GB | 0.05 GB | **0.8 GB** | 23.7 ms |
| 100 000 × 768 | 0.31 GB | 0.08 GB | **1.2 GB** | 24.0 ms |

RSS is roughly **4× the raw vector bytes**, not 1.25×: one JS object per document
plus JSON parsing dominates. So 1M × 128 extrapolates to ~2 GB of resident memory,
exactly the review's estimate — an 8 GB machine is the right starting point.

I then tried to measure 1M directly rather than extrapolate. **Both attempts
OOM-killed a 2 GB sandbox**: 1M × 128 (512 MB of vectors) and 1M × 64 (256 MB).
The second one matters, because 1M × 64 is only 256 MB of vectors and still did
not fit — confirming that the per-document overhead, not the vectors, is the wall.
The honest status is therefore: **1M is not certified on this hardware**, and the
fix is lazy/mmap loading, which is the top item in "still open".

## High 4 — "is the lock in-process or cross-process?" (clarified and implemented)

It was **in-process only** (a promise chain). The README's "one writer per
directory" was a rule, not a check.

Now there is a real cross-process lock: `data/.writer.lock` with `{pid, host, ts}`.
A second writer — another process *or* another store in the same process — is
refused with a clear message. A lock from a dead pid, another host, or older than
120 s is taken over. Readers never take it, so inspection tools keep working.

Limits, stated: it is advisory (a process that ignores it can still write) and it
is not distributed — on shared storage across hosts, two hosts can both believe
they hold it. One writer per directory remains the rule.

Test: `a second writer is refused by the lock` — in-process, via a spawned child
process, and after release.

## High 5 — "default deployment security" (fixed)

- `--require-auth` (or `RAGFORGE_REQUIRE_AUTH=1`) refuses to start without keys.
- CORS: `*` is now only the *development* default. With keys configured and no
  explicit `--cors`, no cross-origin header is sent at all.
- The server prints a startup warning when auth is off, and names any key that has
  no tenant bound while `--tenant-field` is active.
- Rate limits remain per key.

TLS is still terminated at the proxy, and that is a deliberate choice, not an
oversight: a Node process holding certificates is one more place for a key to leak.

## What I did not do

- **mmap / lazy loading** — the only way to serve more than RAM, and a different
  storage engine. Still the top item.
- **A 1M-vector certification** — two attempts OOM-killed the box; the number I can
  defend is 400 000 × 128 at 0.8 GB and 100 000 × 768 at 1.2 GB.
- **Real-query RAG evaluation** — the harness exists (`bench/eval.ts`), but only you
  can supply real questions with expected documents. The self-consistency fixture
  in the docs proves the harness works, not that retrieval is good.

## Score-keeping

The review's ratings are its own; what changed here is that three of its five
items are now code with tests, one is a corrected measurement, and one is an open
limitation with a measured failure behind it. `npm run test:prod` is 40 checks now
(82 with `npm test`).

---

# Third review: the 100M-vector plan

A third review set the target at **100 million+ vectors** and listed the changes
that implies. This section answers it the way the others were answered: what is
done, what is feasible here, what is arithmetic rather than opinion.

## How much of that plan exists

| plan item | priority given | status in this code | evidence |
|---|---|---|---|
| Hierarchical routing (do not score every segment's centroids) | critical | **not implemented** | `plan()` scores every segment's best centroid: 1 024 dots at 16 segments. At 10 000 segments that is 640 000 dots, ~0.3 s per query before any vector work. A two-level index is the fix and it is feasible; it is not in this version. |
| Disk-resident search (mmap / paged reads) | critical | **not implemented** | every vector is resident. Node has no `mmap` without native code; the feasible pure-JS path is an LRU of loaded segments plus row-range reads from the `.vec` file. |
| Product quantisation (PQ/OPQ) | critical | **not implemented** | int8 and 1-bit exist and are measured (`docs/TUNING.md`). PQ is a real build; nothing here pretends otherwise. |
| Incremental indexing | high | **partially** | `upsert` appends a whole segment (no full rebuild), `compact` merges. Appending into an existing segment's cells is not implemented. |
| Distributed retrieval (shard routing, replica selection) | high | **not implemented** | sharding is "one directory per shard, a router in front" — a deployment pattern, not code in this repo. |
| Recall evaluation on real queries | high | **harness only** | `bench/eval.ts` reports recall@k / MRR / nDCG; it needs your questions and expected documents. |
| 1M benchmark | mandatory | **failed on this box** | attempted twice; the process was OOM-killed both times (1M × 128 and 1M × 64). 400k × 128 = 0.8 GB RSS, 100k × 768 = 1.2 GB. |
| 10M / 50M / 100M benchmarks | mandatory | **not attempted** | 10M × 128 is ~5 GB of vectors and, at the measured ~4× RSS ratio, ~20 GB resident. It needs a 32 GB machine before the number would mean anything. |
| Failure tests (crash, restart, replica loss) | mandatory | **partly done** | SIGKILL mid-write, restart, corrupt-segment quarantine, restore round-trip. Replica loss is N/A: there are no replicas. |
| Security tests (cross-tenant) | mandatory | **done** | tenant bound to the key; cross-tenant search/count/lookup/upsert attempts all tested. |
| Soak 24–72 h | mandatory | **not done** | the soak is 3 000 mixed operations (~20 s). A 24 h run is a scheduling decision, not a code change. |

## What I added instead, and why

The review's critical items are scale work that cannot be validated on a 2 GB box.
Two things could be, and both were real gaps rather than scale features:

### Durability (was: atomic but not durable)

`writeFile` + `rename` is atomic, not durable: a power cut could leave a correctly
named, **zero-length** file. Every write now goes through `fsync → rename →
fsync(dir)` (`src/fsutil.ts`). Measured cost: **~2 300 docs/s with fsync vs
~7 500 without** — 3× on writes, which is the price of the guarantee. `--no-fsync`
exists for bulk loads you can re-run.

Recovery is automatic for temp files and stale locks; `cli repair` handles a
corrupt segment by quarantining it (nothing deleted) and rebuilding the manifest
from survivors.

### Backups (was: a documented `tar`, untested)

`--backup-dir`, `--backup-interval-min`, `--backup-keep` take a consistent
snapshot on a timer and prune old ones. `snapshotTo` re-reads the manifest after
copying and retries if a write landed mid-copy, then verifies counts and sidecar
sizes. `cli restore` verifies the snapshot before touching the target and refuses
a non-empty target without `--force`. The test asserts the restored directory has
identical rows, live/deleted counts and search results — including a tombstone.

### Deeper security

- Keys can be stored **hashed** (`sha256:<hex>`), compared in constant time, so a
  leaked config or log cannot be replayed.
- An **audit log** (`--audit-log`) records upsert/update/delete, refused scopes and
  failed auth with tenant and request id — never the token.
- `--require-auth` refuses to start without keys; CORS stops being a wildcard once
  keys are configured.

## Is 100M feasible on this design? Honest answer

**Not in one process, and not with this memory model.** The arithmetic:

| corpus | vector data (float32 + int8) | resident memory at the measured ~4× | one box? |
|---|---|---|---|
| 1M × 128 | 0.6 GB | ~2 GB | 8 GB machine |
| 10M × 128 | 6 GB | ~20 GB | 32 GB machine |
| 100M × 128 | 60 GB | ~200 GB | not one box |

The measured 4× is the per-document JS object plus JSON parsing, not the vectors —
which is exactly why 1M × 64 (only 256 MB of vectors) still OOM-killed a 2 GB box.

What *is* feasible without a rewrite:

1. **This engine as the per-shard component.** 1M–10M per shard, one directory per
   shard, a router in front that fans out and merges. That is the review's own
   proposed architecture, minus the coordinator code.
2. **Lazy/LRU segment loading**, which turns "must fit in RAM" into "the hot set
   must fit in RAM". The highest-value next change.
3. **A two-level routing index** so the coordinator does not score every shard's
   centroids.

What is not feasible here, and should be said plainly: a 100M-vector benchmark, PQ
tuning at that scale, and anything involving replicas — none of that can be
produced or verified on this hardware, and a number invented for it would be worse
than no number.

## Score-keeping after this round

| area | before this round | now |
|---|---|---|
| durability (power loss) | atomic only | fsync + directory fsync + temp sweep + repair |
| backup | `tar` in the README | timed snapshots, retention, verified restore |
| key handling | plaintext keys in config | hashed keys, constant-time compare, audit log |
| cross-tenant | filter-based (bypassable) | bound to the key, 403 on mismatch |
| 1M vectors | extrapolated | attempted and OOM-killed — the extrapolation is confirmed |

Tests: **90** (42 feature + 48 adversarial), all passing from a clean extract.
