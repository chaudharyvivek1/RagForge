# Changelog

Versions before 1.2 were the same engine under an earlier name; the entries are
kept because the behaviour changes are what matter.

## 1.2.1 — documentation site

Documentation site in `docs/`: every markdown page rendered to HTML and published
with GitHub Pages (`node docs/site/build.mjs`).

## 1.2.0 — durability, backups, tenant-bound keys

Security
- API keys can be stored as `sha256:<hex>` and are compared with
  `crypto.timingSafeEqual`; a leaked config or log line cannot be replayed.
- The tenant is bound to the API key and injected server-side; a request naming
  another tenant returns `403` instead of being silently rewritten. Applies to
  search, batch, count, update, delete, lookup and upsert.
- `--require-auth` refuses to start without keys. CORS is no longer `*` once keys
  are configured.
- `--audit-log` writes JSONL for upserts, updates, deletes, refused scopes and
  failed auth — with tenant and request id, never the token.

Durability
- Every write is `fsync` → `rename` → `fsync(directory)`. Before this, a power cut
  could leave a correctly named, zero-length file. Costs ~3× write throughput
  (~2 300 docs/s with fsync vs ~7 500 without); `--no-fsync` opts out for bulk loads.
- Stray `.tmp` files are swept at startup; a stale writer lock (dead pid, >120 s)
  is taken over.
- `cli repair` quarantines unreadable segments (nothing deleted) and rebuilds the
  manifest; `cli verify` checks files, counts, sidecar sizes and index postings.

Backups
- `--backup-dir`, `--backup-interval-min`, `--backup-keep`: consistent snapshots on
  a timer, pruned automatically.
- `cli backup` / `cli restore` / `cli snapshot`. A snapshot re-reads the manifest
  after copying and retries if a write landed mid-copy, then verifies counts and
  sidecar sizes. Restore verifies the snapshot and refuses a non-empty target
  without `--force`.

Cross-process safety
- `data/.writer.lock`: a second writer — another process or another store in the
  same process — is refused instead of racing the manifest.

## 1.1.0 — the production surface

- Payload index (`.idx`): field → value → rows plus doc id → row. Equality and
  `$in` filters jump to rows instead of scanning the payload; selective filters
  1.6× faster, `count` 4.9× faster, broad filters unchanged (the jump is skipped
  when it cannot pay for itself).
- `POST /lookup` for direct id → doc reads.
- Filter DSL v2: `$and/$or/$nor/$not`, `$regex`, `$size`, `$type`, `$exists`,
  `$contains`, `$startsWith`, `$endsWith`, `$all`; validated with the failing path
  in the error, compiled filters cached.
- Sort by payload (multi-key, missing values last, stable ties), `offset`
  pagination, `select` projection, `POST /count`.
- Tombstone deletes and payload updates; `compact` purges and merges.
- API keys with `ro`/`rw` scopes, per-key rate limits, `/metrics` (Prometheus),
  JSON access log, `x-request-id`, `/ready` vs `/health`, Dockerfile, systemd unit.
- 90 tests (42 feature + 48 adversarial): differential fuzzing of filters and
  sorts against an independent reference, crash (`SIGKILL`) recovery, 3 000-op
  soak, 20 concurrent upserts.

## 1.0.0 — first complete engine

- Segmented JSON storage: one immutable file per segment with its own IVF cells,
  float32 vectors (inline or `.vec` sidecar), optional int8/1-bit codes with
  float32 rescoring.
- Router: score segment centroids, then cells, then rows.
- Hybrid BM25 + vector search, MMR, exact mode, worker-thread sharding.
- Measured: 400k × 128 at 0.8 GB RSS and 23.7 ms p50; 100k × 768 at 1.2 GB and
  24 ms p50, recall@10 100 % against a full scan.
