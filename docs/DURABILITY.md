# Durability and backups

The question this answers: **if the machine loses power or the process is killed,
do I lose data?** With the defaults in this version: no committed write is lost,
and you can keep rolling copies in a separate folder.

## What happens on a crash, step by step

Every mutation follows the same shape:

```
write the new bytes to <file>.<pid>.<rand>.tmp   (fsync)
rename the temp file over <file>                (atomic)
fsync the directory                             (the rename itself is durable)
```

Before this version the first and third steps were missing: `rename` gave
*atomicity* (a reader never saw a half-written file) but not *durability* — a power
cut could leave a correctly named, **zero-length** file, because the directory
entry can reach disk before the file's data does. That is now closed
(`src/fsutil.ts`).

| operation | what is fsynced |
|---|---|
| `upsert` | segment JSON, `.vec`, `.i8`/`.b1`, `.idx`, then the manifest |
| `update` | the rewritten segment JSON + `.idx`, then the manifest |
| `delete` | the `.del` tombstone file |
| `compact`, `ingest`, `repair` | every file they write |

Cost, measured on this box (1 000 docs in 5 segments):

```
fsync on    439 ms   ~2 300 docs/s
fsync off   132 ms   ~7 500 docs/s
```

You pay about **3× on write throughput** for the guarantee. For a one-off bulk
load you can opt out with `--no-fsync` on `cli ingest` (or `RAGFORGE_FSYNC=off`) and
re-run the load if it dies; for anything a user waits on, leave it on.

## Recovery: what the server does by itself

1. **Stray temp files** from an interrupted write are swept at startup
   (`recovery: removed N temp file(s)`).
2. **Tombstones, sidecars and indexes are optional at load** — a missing `.del` or
   `.idx` degrades to "nothing deleted" / "no payload index" instead of failing.
3. **A killed writer's lock** is taken over: the `.writer.lock` records the pid, and
   a lock from a dead process (or older than 120 s) does not block the next start.

What it does **not** do by itself: repair a segment file that was already
corrupted on disk (bit rot, a truncated copy, a bad edit). That is `cli repair`.

## `cli repair`

```bash
node dist/src/cli.js repair --dir data
```

- sweeps temp files,
- moves any segment file that cannot be parsed (and its sidecars) into
  `data/quarantine/` — **nothing is deleted**,
- rebuilds `manifest.json` from the survivors,
- re-verifies the result and prints what it kept, quarantined and what still fails.

Verified end to end: truncate a segment to half its bytes → `repair` quarantines
that one file, keeps the other, `verify` returns OK, and the surviving segment
still answers queries.

## Backups: a folder of copies

Two ways, same code path (`src/backup.ts`):

**From the server, on a timer** — the answer to "keep a backup folder":

```bash
node dist/src/server.js --dir /var/lib/ragforge --port 8080 \
  --backup-dir /mnt/backups/ragforge --backup-interval-min 60 --backup-keep 7
```

It takes one snapshot at startup, then every 60 minutes, keeping the newest 7.
Each snapshot is a full, self-consistent copy in `…/<timestamp>/`. Put
`--backup-dir` on a **different disk** from `--dir`; a backup on the same disk
survives a process crash but not a disk failure.

**By hand:**

```bash
node dist/src/cli.js backup  --dir data --out backups/$(date +%F) --keep 7
node dist/src/cli.js restore --from backups/2026-11-27 --dir data          # refuses a non-empty target
node dist/src/cli.js restore --from backups/2026-11-27 --dir data --force  # overwrite on purpose
```

### Why a snapshot is consistent, and a plain `cp` is not

Segments are immutable, but three things are not: `update` rewrites a segment's
JSON, `delete` writes a `.del`, and every segment has sidecar files. A copy that
overlaps a write can capture a segment and its index from different moments.

`snapshotTo` therefore:

1. reads the manifest and copies exactly the files it references,
2. **re-reads the manifest** — if `updatedAt` moved, a write landed mid-copy and it
   retries (3 attempts by default),
3. verifies the copy: doc counts match the manifest, every `.vec` is exactly
   `rows × dim × 4` bytes, every referenced `.idx` was copied.

It prints whether the copy was stable on the first attempt or needed a retry, and
exits non-zero if it could not get a stable one.

### Restore is verified, not hopeful

`restoreFrom` verifies the snapshot *before* touching the target, refuses a
non-empty target without `--force`, then copies and fsyncs. The test asserts the
restored directory has identical row counts, live/deleted counts, segment count
and search results to the original — including a tombstone that must survive.

## What this still does not protect against

| failure | status |
|---|---|
| process killed mid-write | covered — atomic + fsync + sweep |
| power loss mid-write | covered — fsync before rename |
| disk corruption / bad edit | `cli repair` quarantines, does not recover the data |
| disk failure | only a backup on another disk helps — set `--backup-dir` |
| ransomware / accidental `rm -rf` | off-site copies; nothing here prevents it |
| two hosts on one shared directory | not safe — the lock is per host (see `docs/AUDIT.md`) |

## Recommended production settings

```bash
node dist/src/server.js \
  --dir /var/lib/ragforge \
  --backup-dir /mnt/backups/ragforge --backup-interval-min 30 --backup-keep 14 \
  --audit-log /var/log/ragforge/audit.jsonl \
  --require-auth --tenant-field tenant
```

and a nightly `cli verify --dir /var/lib/ragforge` from cron, which is cheap and
catches a truncated file before a query does.
