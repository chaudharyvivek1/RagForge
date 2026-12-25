# How to use it

Recipes, in the order you will need them. Each one is runnable.

1. [Build an index from your own embeddings](#1-build-an-index-from-your-own-embeddings)
2. [Serve it](#2-serve-it)
3. [Query it](#3-query-it)
4. [Keep it in sync](#4-keep-it-in-sync)
5. [Tune it](#5-tune-it)
6. [Deploy it](#6-deploy-it)
7. [Back it up, restore it, upgrade it](#7-back-it-up-restore-it-upgrade-it)
8. [Troubleshoot](#8-troubleshoot)

---

## 1. Build an index from your own embeddings

The database stores vectors plus a payload. It never calls an embedding model, so
whatever produced the vectors is your choice — the only rule is that every vector
has the same length.

### From a Python pipeline

```python
import json, numpy as np
from sentence_transformers import SentenceTransformer

model = SentenceTransformer("BAAI/bge-base-en-v1.5")   # 768 dims
chunks = [c for c in load_your_corpus()]               # list of dicts

with open("corpus.jsonl", "w") as f:
    for batch_start in range(0, len(chunks), 512):
        batch = chunks[batch_start:batch_start + 512]
        vecs = model.encode([c["text"] for c in batch], normalize_embeddings=True)
        for c, v in zip(batch, vecs):
            f.write(json.dumps({
                "id": c["id"],
                "text": c["text"],                       # keeps BM25 hybrid working
                "vector": [round(float(x), 6) for x in v],
                "meta": {"source": c["source"], "lang": c["lang"], "year": c["year"]},
            }) + "\n")
```

Normalise the vectors yourself (`normalize_embeddings=True`). The index normalises
again when the metric is cosine, so doing it twice is harmless — but an
unnormalised vector from a *dot-product* model must stay unnormalised, so set
`--metric dot` in that case.

```bash
node dist/src/cli.js ingest --in corpus.jsonl --out /var/lib/ragforge --batch 5000
```

`--batch` is docs per segment. 5 000–20 000 is a good range: small segments give
faster incremental upserts, large ones give cheaper routing.

### From Node

```ts
import { VectorStore } from 'ragforge-db';

const store = await VectorStore.open({ dir: 'data' });
const docs = rows.map((r) => ({ id: r.id, text: r.text, meta: { lang: r.lang } }));
const vectors = new Float32Array(rows.length * 768);
rows.forEach((r, i) => vectors.set(r.embedding, i * 768));

await store.upsert(docs, vectors, { quantize: 'int8', dim: 768 });
```

### Rebuilding an existing directory

If you edited segment files by hand or copied a partial directory:

```bash
node dist/src/cli.js reindex --dir /var/lib/ragforge     # rebuild manifest.json from segments/
```

---

## 2. Serve it

```bash
node dist/src/server.js --dir /var/lib/ragforge --port 8080 --workers 0
```

With auth and limits:

```bash
RAGFORGE_KEYS='{"sk_live_abc":{"scope":"rw","rps":200},"sk_dash":{"scope":"ro","rps":50}}' \
  node dist/src/server.js --dir /var/lib/ragforge --port 8080
```

Or from a config file (`--config ragforge.json`), or with Docker:

```bash
docker compose up -d --build     # mounts ./data, reads .env
```

Startup prints the shape of what it loaded:

```
ragforge listening on http://0.0.0.0:8080  segments=16 rows=200000 dim=128 metric=cosine workers=1 auth=on loadMs=2267.9
```

---

## 3. Query it

### Vector search

```bash
curl -s localhost:8080/search -H 'content-type: application/json' -d '{
  "vector": [0.013, -0.041, ...],
  "k": 5,
  "filter": { "lang": "en", "year": { "$gte": 2022 } },
  "select": ["id", "text"]
}'
```

### Hybrid (semantic + keywords)

Send both. `hybrid` is the weight on the vector score; 0.5 is a reasonable start
for short queries.

```json
{ "vector": [...], "text": "gst refund policy", "hybrid": 0.6, "k": 10 }
```

### Keyword-first (no embedding)

```json
{ "text": "invoice 2024", "hybrid": 0.2, "k": 10 }
```

`text` alone also produces a hashed bag-of-words vector, so you always get
results. Treat that as a fallback, not as semantic search.

### Paginate

```json
{ "vector": [...], "k": 20, "offset": 40, "rescore": 128 }
```

Pages are prefixes of one big page while `offset + k <= rescore`.

### Browse by a field

```json
{ "vector": [...], "sort": "year:desc", "k": 20, "filter": { "lang": "en" } }
```

The vector still comes back in `score`, but the order is the sort spec.

### Count without scoring

```json
{ "filter": { "year": { "$gte": 2022 } } }
```

### Batches

```json
{ "k": 5, "queries": [ { "vector": [...] }, { "text": "refund", "filter": { "lang": "en" } } ] }
```

---

## 4. Keep it in sync

| change | how | cost |
|---|---|---|
| new documents | `POST /upsert` with docs + vectors | one segment build (~4 400 docs/s measured) |
| payload change | `POST /update` with `ids` or `filter` | rewrites the touched segment file |
| different vector for a doc | upsert a new doc, delete the old id | one build |
| remove documents | `POST /delete` with `ids` or `filter` | tombstone write (~132 000 rows/s) |
| reclaim space | `node dist/src/cli.js compact --dir data` | rewrites + merges; run it off-peak |

Re-embedding is always "write new, delete old": vectors live in immutable
segments, so there is no in-place vector update.

---

## 5. Tune it

1. Build from your real embeddings.
2. Measure recall honestly:

```bash
node dist/bench/matrix.js --phase sweep --rows 200000 --dim 768 --shape clustered
node dist/bench/matrix.js --report        # -> docs/BENCHMARKS.md
```

3. Pick `topCells` from the recall table (start at 2–4).
4. Only then consider quantisation — it buys memory, not speed, in Node.
5. Re-tune when the embedding model, corpus or hardware changes.

Full reasoning and the measured numbers: `docs/TUNING.md`.

---

## 6. Deploy it

### Docker

```bash
cp .env.example .env      # set RAGFORGE_KEYS, RAGFORGE_DIR
docker compose up -d --build
curl -s localhost:8080/ready
```

The image runs as a non-root user, keeps data on a volume, and has a
`HEALTHCHECK` on `/health`.

### systemd

```bash
sudo useradd -r -s /usr/sbin/nologin ragforge
sudo mkdir -p /var/lib/ragforge /etc/ragforge && sudo chown ragforge:ragforge /var/lib/ragforge
sudo cp ragforge.service /etc/systemd/system/
sudo cp .env.example /etc/ragforge/env && sudo chmod 600 /etc/ragforge/env
sudo systemctl daemon-reload && sudo systemctl enable --now ragforge
```

The unit runs unprivileged with `ProtectSystem=strict`, a single writable path,
and `MemoryMax` — size that at roughly your vector bytes + 30 %.

### Behind a proxy

Terminate TLS at nginx/caddy/ALB and keep the app on a private port:

```nginx
location /v1/ {
    proxy_pass http://127.0.0.1:8080/;
    proxy_set_header x-request-id $request_id;
    proxy_read_timeout 30s;
}
```

### Probes and metrics

```yaml
livenessProbe:  { httpGet: { path: /health, port: 8080 } }
readinessProbe: { httpGet: { path: /ready,  port: 8080 } }
```

Scrape `/metrics` (Prometheus text) for `ragforge_queries_total`,
`ragforge_query_ms_total`, `ragforge_live_rows`, `ragforge_responses_total{status}`.

---

## 7. Back it up, restore it, upgrade it

```bash
# snapshot while running: segments are immutable, the manifest is renamed atomically
tar czf ragforge-$(date +%F).tgz -C /var/lib ragforge

# restore
sudo systemctl stop ragforge
sudo tar xzf ragforge-2026-11-27.tgz -C /var/lib
sudo systemctl start ragforge
```

Upgrades are a binary swap and a restart; the manifest is versioned and unknown
fields are preserved. To reindex without downtime, build a second directory,
start a second process on another port, flip the proxy, stop the first.

---

## 8. Troubleshoot

| symptom | likely cause | fix |
|---|---|---|
| recall much lower than the benchmark | your embeddings are isotropic, or `topCells` too low | raise `topCells`; check `timings.scanned` |
| `timings.mode` is `float32` but you asked for `binary` | the segment has no `.b1` codes | rebuild with `--quantize binary` |
| search returns fewer hits than `k` | filter too selective, or most rows deleted | check `count` with the same filter |
| 429s | per-key `rps` | raise `rps`, or batch with `/search/batch` |
| 503 on `/ready` | segments failed to load | read the startup log line; run `cli stats` |
| memory keeps growing | many small segments from upserts | `cli compact`, then restart |
| slow sorted queries | `sort` collects every routed row | add a filter, or lower `sortLimit` |
| slow first query after start | cold page cache | warm with a few queries, or raise the readiness delay |
| `manifest.json` not found | wrong `--dir` | `--dir` must contain `manifest.json` |
| a write failed with ENOENT on a `.tmp` file | two processes writing one directory | one writer per directory — that is the contract |
