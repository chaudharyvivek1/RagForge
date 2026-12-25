#!/usr/bin/env node
/**
 * CLI.
 *
 *   node dist/src/cli.js demo    --out data --count 5000 --dim 128 --segments 5
 *   node dist/src/cli.js ingest  --in corpus.jsonl --out data
 *   node dist/src/cli.js reindex --dir data
 *   node dist/src/cli.js compact --dir data [--min 5000]
 *   node dist/src/cli.js stats   --dir data [--workers 2]
 *   node dist/src/cli.js search  --dir data --text "invoice payment" --k 5
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
import { generateCorpus } from './corpus';
import { defaultNlist, readTombstones, tombstonePath, writeSegment } from './segment';
import { VectorStore, emptyManifest, readManifest, writeManifest } from './store';
import { acquireWriterLock, readWriterLock } from './lock';
import { pruneBackups, restoreFrom, snapshotTo, stamp, verifyCopy } from './backup';
import { setDurability } from './fsutil';
import { repairDirectory } from './repair';
import type { DocRecord, Manifest, ManifestSegmentEntry, Metric, SegmentFile } from './types';

function parseFlags(argv: string[]): { cmd: string; flags: Record<string, string> } {
  const flags: Record<string, string> = {};
  let cmd = '';
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        flags[key] = next;
        i++;
      } else flags[key] = 'true';
    } else if (!cmd) {
      cmd = a;
    }
  }
  return { cmd, flags };
}

function n(v: string | undefined, fallback: number): number {
  const x = Number(v);
  return Number.isFinite(x) ? x : fallback;
}

async function cmdDemo(flags: Record<string, string>): Promise<void> {
  const out = path.resolve(flags.out ?? 'data');
  const count = n(flags.count, 5000);
  const dim = n(flags.dim, 128);
  const segments = Math.max(1, n(flags.segments, 5));
  // --sidecar (alias --binary): keep vectors in a float32 .vec file instead of
  // inline JSON. Not the same thing as --quantize binary, which is 1-bit codes.
  const sidecarFlag = flags.sidecar ?? flags.binary;
  const binary = sidecarFlag !== undefined && sidecarFlag !== 'false';
  const quantize: false | 'int8' | 'binary' =
    flags.quantize === 'false' ? false : flags.quantize === 'binary' ? 'binary' : 'int8';
  const metric = (flags.metric as Metric) ?? 'cosine';

  const clusters = n(flags.clusters, Math.max(4, Math.round(count / 200)));
  const spread = Number(flags.spread ?? 0.35);
  const { docs, vectors } = generateCorpus({ count, dim, clusters, spread });

  await fsp.rm(path.join(out, 'segments'), { recursive: true, force: true });
  await fsp.mkdir(path.join(out, 'segments'), { recursive: true });

  const manifest: Manifest = emptyManifest(dim, metric);
  const per = Math.ceil(count / segments);
  const t0 = performance.now();

  for (let s = 0; s < segments; s++) {
    const from = s * per;
    const to = Math.min(count, from + per);
    if (to <= from) break;
    const slice = vectors.subarray(from * dim, to * dim);
    const entry = await writeSegment({
      dir: out,
      id: `seg-${String(s).padStart(4, '0')}`,
      dim,
      metric,
      docs: docs.slice(from, to),
      vectors: new Float32Array(slice),
      nlist: defaultNlist(to - from),
      binary,
      quantize,
      indexFields: flags['no-index'] === 'true' ? false : undefined,
    });
    manifest.segments.push(entry);
    process.stdout.write(
      `  wrote ${entry.id}  rows=${entry.count}  nlist=${entry.nlist}  bytes=${entry.bytes}` +
        `${entry.quantized ? `  int8 scale=${(entry.quantScale ?? 0).toFixed(5)}` : ''}\n`,
    );
  }

  await writeManifest(out, manifest);
  console.log(
    `demo: ${count} rows, dim ${dim}, ${manifest.segments.length} segments in ${Math.round(performance.now() - t0)} ms -> ${out}`,
  );
  console.log(`try: node dist/src/server.js --dir ${flags.out ?? 'data'} --port 8080`);
}

async function cmdIngest(flags: Record<string, string>): Promise<void> {
  if (flags['no-fsync'] === 'true') setDurability(false);
  const input = flags.in;
  if (!input) throw new Error('ingest needs --in <corpus.jsonl>');
  const out = path.resolve(flags.out ?? 'data');
  const perSegment = n(flags.batch, 5000);
  const binary = flags.binary !== 'false';
  const quantize: false | 'int8' | 'binary' =
    flags.quantize === 'false' ? false : flags.quantize === 'binary' ? 'binary' : 'int8';
  await fsp.mkdir(out, { recursive: true });

  let manifest: Manifest;
  try {
    manifest = await readManifest(out);
  } catch {
    manifest = emptyManifest(0, 'cosine');
  }

  const rl = readline.createInterface({ input: fs.createReadStream(input), crlfDelay: Infinity });
  let docs: DocRecord[] = [];
  let vecs: number[][] = [];
  let dim = manifest.dim;
  let total = 0;
  let written = 0;

  const flush = async (): Promise<void> => {
    if (docs.length === 0) return;
    const flat = new Float32Array(docs.length * dim);
    for (let i = 0; i < docs.length; i++) for (let d = 0; d < dim; d++) flat[i * dim + d] = vecs[i][d];
    const id = `seg-${String(manifest.segments.length).padStart(4, '0')}`;
    const entry = await writeSegment({
      dir: out,
      id,
      dim,
      metric: manifest.metric,
      docs,
      vectors: flat,
      nlist: defaultNlist(docs.length),
      binary,
      quantize,
    });
    manifest.segments.push(entry);
    await writeManifest(out, manifest);
    written++;
    console.log(`  ${id}  rows=${entry.count}  bytes=${entry.bytes}`);
    docs = [];
    vecs = [];
  };

  for await (const line of rl) {
    if (!line.trim()) continue;
    const row = JSON.parse(line) as { id?: string; text?: string; vector?: number[]; meta?: Record<string, unknown> };
    if (!Array.isArray(row.vector)) throw new Error('every line needs a "vector" array');
    if (!dim) {
      dim = row.vector.length;
      manifest.dim = dim;
    }
    if (row.vector.length !== dim) throw new Error(`line vector has ${row.vector.length} dims, expected ${dim}`);
    docs.push({ id: row.id ?? `row-${total}`, text: row.text, meta: row.meta });
    vecs.push(row.vector);
    total++;
    if (docs.length >= perSegment) await flush();
  }
  await flush();
  if (manifest.segments.length > 0 && manifest.dim === 0) manifest.dim = dim;
  await writeManifest(out, manifest);
  console.log(`ingest: ${total} rows into ${written} new segments -> ${out}`);
}

async function cmdReindex(flags: Record<string, string>): Promise<void> {
  const dir = path.resolve(flags.dir ?? 'data');
  const segDir = path.join(dir, 'segments');
  const files = (await fsp.readdir(segDir)).filter((f) => f.endsWith('.json')).sort();
  const segments: ManifestSegmentEntry[] = [];
  let dim = 0;
  let metric: Metric = 'cosine';

  for (const f of files) {
    const raw = await fsp.readFile(path.join(segDir, f), 'utf8');
    const file = JSON.parse(raw) as SegmentFile;
    dim = file.dim;
    metric = file.metric ?? 'cosine';
    const stat = await fsp.stat(path.join(segDir, f));
    segments.push({
      id: file.id,
      path: path.join('segments', f),
      count: file.count ?? file.docs.length,
      dim: file.dim,
      metric,
      nlist: file.cells ? file.cells.length : defaultNlist(file.docs.length),
      centroids: (file.cells ?? []).map((c) => c.c),
      bytes: stat.size,
      createdAt: file.createdAt,
    });
    console.log(`  ${file.id}  rows=${file.docs.length}  nlist=${file.cells?.length ?? 0}`);
  }

  const manifest: Manifest = { version: 1, dim, metric, updatedAt: new Date().toISOString(), segments };
  await writeManifest(dir, manifest);
  console.log(`reindex: ${segments.length} segments, dim ${dim}, metric ${metric} -> ${dir}/manifest.json`);
}

/** Rewrite one segment without its tombstoned rows. Same id, new file. */
async function purgeSegment(dir: string, entry: ManifestSegmentEntry): Promise<number> {
  const raw = await fsp.readFile(path.join(dir, entry.path), 'utf8');
  const file = JSON.parse(raw) as SegmentFile;
  const dim = file.dim;
  const count = file.docs.length;
  const alive = await readTombstones(dir, entry.id, count);
  if (!alive) return 0;

  let data: Float32Array;
  if (file.vectorsFile) {
    const buf = await fsp.readFile(path.join(dir, 'segments', file.vectorsFile));
    const copy = new Uint8Array(buf.byteLength);
    copy.set(buf);
    data = new Float32Array(copy.buffer, 0, count * dim);
  } else if (file.vectors) {
    data = new Float32Array(count * dim);
    file.vectors.forEach((v, i) => {
      for (let d = 0; d < dim; d++) data[i * dim + d] = v[d];
    });
  } else {
    throw new Error(`segment ${entry.id} has no float32 vectors; cannot purge (requantise it first)`);
  }

  const keepRows: number[] = [];
  for (let i = 0; i < count; i++) if (alive[i] === 1) keepRows.push(i);
  const removed = count - keepRows.length;
  if (removed === 0) return 0;
  if (keepRows.length === 0) {
    // everything is dead: drop the segment entirely
    for (const ext of ['.json', '.vec', '.i8', '.b1', '.del']) {
      await fsp.rm(path.join(dir, 'segments', `${entry.id}${ext}`), { force: true });
    }
    return removed;
  }

  const docs = keepRows.map((i) => file.docs[i]);
  const kept = new Float32Array(keepRows.length * dim);
  keepRows.forEach((row, i) => kept.set(data.subarray(row * dim, row * dim + dim), i * dim));

  await writeSegment({
    dir,
    id: entry.id,
    dim,
    metric: file.metric ?? 'cosine',
    docs,
    vectors: kept,
    nlist: entry.nlist,
    binary: !!file.vectorsFile,
    quantize: file.bitsFile ? 'binary' : file.codesFile ? 'int8' : false,
  });
  await fsp.rm(tombstonePath(dir, entry.id), { force: true });
  return removed;
}

async function cmdCompact(flags: Record<string, string>): Promise<void> {
  const dir = path.resolve(flags.dir ?? 'data');
  const minRows = n(flags.min, 5000);
  const purge = flags.purge !== 'false';
  const release = await acquireWriterLock(dir);
  try {
  let manifest = await readManifest(dir);

  // 1. drop tombstoned rows, segment by segment
  if (purge) {
    let freed = 0;
    for (const entry of manifest.segments) {
      const removed = await purgeSegment(dir, entry);
      if (removed > 0) {
        freed += removed;
        console.log(`  purged ${removed} deleted rows from ${entry.id}`);
      }
    }
    if (freed > 0) {
      // reload the manifest: purged segments may have disappeared entirely
      const segDir = path.join(dir, 'segments');
      const alive = new Set((await fsp.readdir(segDir)).filter((f) => f.endsWith('.json')).map((f) => f.replace(/\.json$/, '')));
      manifest = { ...manifest, segments: manifest.segments.filter((s) => alive.has(s.id)) };
      await writeManifest(dir, manifest);
      console.log(`compact: reclaimed ${freed} rows`);
    }
  }

  // 2. merge small segments
  const small = manifest.segments.filter((s) => s.count < minRows);
  if (small.length < 2) {
    console.log(`compact: nothing to merge (${small.length} segment(s) under ${minRows} rows)`);
    return;
  }

  const segDir = path.join(dir, 'segments');
  const docs: DocRecord[] = [];
  const rows: Float32Array[] = [];
  let dim = manifest.dim;
  for (const entry of small) {
    const raw = await fsp.readFile(path.join(dir, entry.path), 'utf8');
    const file = JSON.parse(raw) as SegmentFile;
    dim = file.dim;
    let data: Float32Array;
    if (file.vectorsFile) {
      const buf = await fsp.readFile(path.join(segDir, file.vectorsFile));
      const copy = new Uint8Array(buf.byteLength);
      copy.set(buf);
      data = new Float32Array(copy.buffer, 0, file.docs.length * dim);
    } else {
      data = new Float32Array(file.docs.length * dim);
      (file.vectors ?? []).forEach((v, i) => {
        for (let d = 0; d < dim; d++) data[i * dim + d] = v[d];
      });
    }
    const alive = await readTombstones(dir, entry.id, file.docs.length);
    if (alive) {
      const keep: number[] = [];
      for (let i = 0; i < alive.length; i++) if (alive[i] === 1) keep.push(i);
      const kept = new Float32Array(keep.length * dim);
      keep.forEach((row, i) => {
        kept.set(data.subarray(row * dim, row * dim + dim), i * dim);
        docs.push(file.docs[row]);
      });
      rows.push(kept);
    } else {
      docs.push(...file.docs);
      rows.push(data);
    }
  }

  const flat = new Float32Array(docs.length * dim);
  let w = 0;
  for (const r of rows) {
    flat.set(r, w);
    w += r.length;
  }

  const id = `seg-${String(manifest.segments.length).padStart(4, '0')}`;
  const entry = await writeSegment({
    dir,
    id,
    dim,
    metric: manifest.metric,
    docs,
    vectors: flat,
    nlist: defaultNlist(docs.length),
    binary: flags.binary !== 'false',
    quantize: flags.quantize === 'false' ? false : flags.quantize === 'binary' ? 'binary' : 'int8',
  });

  // park the merged files instead of deleting them
  const trash = path.join(dir, 'trash');
  await fsp.mkdir(trash, { recursive: true });
  for (const s of small) {
    for (const ext of ['.json', '.vec', '.i8', '.b1', '.del']) {
      const p = path.join(segDir, `${s.id}${ext}`);
      if (fs.existsSync(p)) await fsp.rename(p, path.join(trash, `${s.id}${ext}`));
    }
  }

  const keep = manifest.segments.filter((s) => s.count >= minRows);
  keep.push(entry);
  await writeManifest(dir, { ...manifest, segments: keep });
  console.log(`compact: merged ${small.length} segments into ${id} (${entry.count} rows); originals moved to ${trash}`);
  } finally {
    await release();
  }
}

async function cmdDelete(flags: Record<string, string>): Promise<void> {
  const store = await VectorStore.open({ dir: flags.dir ?? 'data', workers: 0, writer: true });
  const ids = flags.ids ? flags.ids.split(',').map((s) => s.trim()).filter(Boolean) : undefined;
  const filter = flags.filter ? (JSON.parse(flags.filter) as Record<string, unknown>) : undefined;
  const res = await store.delete({ ids, filter });
  console.log(JSON.stringify(res, null, 2));
  await store.close();
}

async function cmdCount(flags: Record<string, string>): Promise<void> {
  const store = await VectorStore.open({ dir: flags.dir ?? 'data', workers: 0 });
  const filter = flags.filter ? (JSON.parse(flags.filter) as Record<string, unknown>) : undefined;
  const res = await store.count({ filter });
  console.log(JSON.stringify(res, null, 2));
  await store.close();
}

/** Integrity check: every file the manifest promises, and every count it claims. */
async function cmdVerify(flags: Record<string, string>): Promise<void> {
  const dir = path.resolve(flags.dir ?? 'data');
  const problems: string[] = [];
  const manifest = await readManifest(dir);
  let rows = 0;
  let dead = 0;
  let indexed = 0;

  for (const entry of manifest.segments) {
    const file = path.join(dir, entry.path);
    if (!fs.existsSync(file)) {
      problems.push(`${entry.id}: manifest points at a missing file ${entry.path}`);
      continue;
    }
    const seg = JSON.parse(await fsp.readFile(file, 'utf8')) as SegmentFile;
    if (seg.docs.length !== entry.count) {
      problems.push(`${entry.id}: manifest says ${entry.count} rows, file has ${seg.docs.length}`);
    }
    rows += seg.docs.length;
    if (seg.dim !== manifest.dim) problems.push(`${entry.id}: dim ${seg.dim} != manifest ${manifest.dim}`);

    for (const [key, name] of [
      ['vectorsFile', 'float32 sidecar'],
      ['codesFile', 'int8 codes'],
      ['bitsFile', '1-bit codes'],
      ['indexFile', 'payload index'],
    ] as const) {
      const f = (seg as unknown as Record<string, string | undefined>)[key];
      if (!f) continue;
      const p = path.join(dir, 'segments', f);
      if (!fs.existsSync(p)) {
        problems.push(`${entry.id}: ${name} ${f} is missing`);
        continue;
      }
      const size = (await fsp.stat(p)).size;
      if (key === 'vectorsFile' && size !== seg.docs.length * seg.dim * 4) {
        problems.push(`${entry.id}: ${f} is ${size} bytes, expected ${seg.docs.length * seg.dim * 4}`);
      }
      if (key === 'codesFile' && size !== seg.docs.length * seg.dim) {
        problems.push(`${entry.id}: ${f} is ${size} bytes, expected ${seg.docs.length * seg.dim}`);
      }
      if (key === 'indexFile') indexed++;
    }

    const alive = await readTombstones(dir, entry.id, seg.docs.length);
    if (alive) {
      for (let i = 0; i < alive.length; i++) if (alive[i] === 0) dead++;
    }

    // the payload index must reference real rows (only if the file survived)
    if (seg.indexFile && fs.existsSync(path.join(dir, 'segments', seg.indexFile))) {
      const raw = JSON.parse(await fsp.readFile(path.join(dir, 'segments', seg.indexFile), 'utf8')) as {
        fields: Record<string, Record<string, number[]>>;
        ids: Record<string, number>;
      };
      for (const [field, values] of Object.entries(raw.fields)) {
        for (const [value, list] of Object.entries(values)) {
          for (const row of list) {
            if (row < 0 || row >= seg.docs.length) {
              problems.push(`${entry.id}: index ${field}=${value} points at row ${row} of ${seg.docs.length}`);
            }
          }
        }
      }
      const idCount = Object.keys(raw.ids ?? {}).length;
      if (idCount !== seg.docs.length) {
        problems.push(`${entry.id}: id index has ${idCount} entries for ${seg.docs.length} docs`);
      }
    }
  }

  // stray temp files from an interrupted write are safe to remove
  const segDir = path.join(dir, 'segments');
  if (fs.existsSync(segDir)) {
    for (const f of await fsp.readdir(segDir)) {
      if (f.endsWith('.tmp')) console.log(`  note: stray temp file ${f} (safe to delete)`);
    }
  }

  const holder = await readWriterLock(dir);
  console.log(
    `verify: ${manifest.segments.length} segments, ${rows} rows, ${dead} tombstoned, ` +
      `${indexed} payload indexes, dim ${manifest.dim}, metric ${manifest.metric}` +
      `${holder ? `, writer lock held by pid ${holder.pid} on ${holder.host}` : ''}`,
  );
  if (problems.length === 0) {
    console.log('verify: OK');
    return;
  }
  console.log(`verify: ${problems.length} problem(s)`);
  for (const p of problems) console.log(`  - ${p}`);
  process.exitCode = 1;
}

/**
 * Consistent snapshot: copy exactly the files one manifest references, and prove
 * the copy is self-consistent before declaring success.
 *
 * Segments are immutable, but `update` rewrites a segment's JSON, deletes write
 * `.del`, and indexes are separate sidecars — so a copy that overlaps a write can
 * capture a segment and its index from different moments. The loop below re-reads
 * the manifest after copying: if `updatedAt` moved, a write landed during the
 * copy and it retries.
 */
async function cmdSnapshot(flags: Record<string, string>): Promise<void> {
  const dir = path.resolve(flags.dir ?? 'data');
  const out = path.resolve(flags.out ?? `snapshot-${new Date().toISOString().replace(/[:.]/g, '-')}`);
  const attempts = Math.max(1, n(flags.retries, 3));

  for (let attempt = 1; attempt <= attempts; attempt++) {
    await fsp.rm(out, { recursive: true, force: true });
    await fsp.mkdir(path.join(out, 'segments'), { recursive: true });

    const manifest = await readManifest(dir);
    await fsp.copyFile(path.join(dir, 'manifest.json'), path.join(out, 'manifest.json'));

    let bytes = 0;
    for (const entry of manifest.segments) {
      const base = path.basename(entry.path, '.json');
      for (const ext of ['.json', '.vec', '.i8', '.b1', '.idx', '.del']) {
        const src = path.join(dir, 'segments', `${base}${ext}`);
        if (!fs.existsSync(src)) continue;
        const dst = path.join(out, 'segments', `${base}${ext}`);
        await fsp.copyFile(src, dst);
        bytes += (await fsp.stat(dst)).size;
      }
    }

    const after = await readManifest(dir);
    if (after.updatedAt !== manifest.updatedAt) {
      console.log(`  attempt ${attempt}: manifest changed during the copy, retrying`);
      continue;
    }

    const problems: string[] = [];
    const copied = JSON.parse(await fsp.readFile(path.join(out, 'manifest.json'), 'utf8')) as typeof manifest;
    for (const entry of copied.segments) {
      const p = path.join(out, entry.path);
      if (!fs.existsSync(p)) {
        problems.push(`${entry.id}: missing ${entry.path}`);
        continue;
      }
      const seg = JSON.parse(await fsp.readFile(p, 'utf8')) as SegmentFile;
      if (seg.docs.length !== entry.count) {
        problems.push(`${entry.id}: ${seg.docs.length} docs, manifest says ${entry.count}`);
      }
      if (seg.vectorsFile) {
        const size = (await fsp.stat(path.join(out, 'segments', seg.vectorsFile))).size;
        if (size !== seg.docs.length * seg.dim * 4) problems.push(`${entry.id}: ${seg.vectorsFile} is truncated`);
      }
      if (seg.indexFile && !fs.existsSync(path.join(out, 'segments', seg.indexFile))) {
        problems.push(`${entry.id}: ${seg.indexFile} was not copied`);
      }
    }

    if (problems.length > 0) {
      console.log(`snapshot: ${problems.length} problem(s) in the copy:`);
      for (const p of problems.slice(0, 10)) console.log(`  - ${p}`);
      process.exitCode = 1;
      return;
    }

    console.log(
      `snapshot: ${copied.segments.length} segments, ${(bytes / 1024 / 1024).toFixed(1)} MB -> ${out}` +
        `${attempt > 1 ? ` (stable on attempt ${attempt})` : ''}`,
    );
    console.log(`archive it with: tar czf ${path.basename(out)}.tgz -C ${path.dirname(out)} ${path.basename(out)}`);
    return;
  }

  console.error(`snapshot: the directory kept changing under ${attempts} attempts — stop writes and retry`);
  process.exitCode = 1;
}

/** One-shot backup: the same code path the server's timer uses. */
async function cmdBackup(flags: Record<string, string>): Promise<void> {
  const dir = path.resolve(flags.dir ?? 'data');
  const out = path.resolve(flags.out ?? path.join('backups', stamp()));
  const res = await snapshotTo(dir, out, Math.max(1, n(flags.retries, 3)));
  if (res.problems.length > 0) {
    console.log(`backup: ${res.problems.length} problem(s)`);
    for (const p of res.problems.slice(0, 10)) console.log(`  - ${p}`);
    process.exitCode = 1;
    return;
  }
  const keep = n(flags.keep, 0);
  const pruned = keep > 0 ? await pruneBackups(path.dirname(out), keep) : [];
  console.log(
    `backup: ${res.segments} segments, ${(res.bytes / 1024 / 1024).toFixed(1)} MB -> ${out}` +
      `${res.attempts > 1 ? ` (stable on attempt ${res.attempts})` : ''}` +
      `${pruned.length > 0 ? `, pruned ${pruned.length} older` : ''}`,
  );
}

async function cmdRestore(flags: Record<string, string>): Promise<void> {
  const from = flags.from;
  if (!from) throw new Error('restore needs --from <snapshot directory>');
  const dir = path.resolve(flags.dir ?? 'data');
  const res = await restoreFrom(path.resolve(from), dir, flags.force === 'true');
  console.log(`restore: ${res.segments} segments, ${(res.bytes / 1024 / 1024).toFixed(1)} MB -> ${dir}`);
}

/** Repair: see src/repair.ts for what it does and why nothing is deleted. */
async function cmdRepair(flags: Record<string, string>): Promise<void> {
  const dir = path.resolve(flags.dir ?? 'data');
  const release = await acquireWriterLock(dir);
  try {
    const report = await repairDirectory(dir);
    if (report.sweptTemps > 0) console.log(`  removed ${report.sweptTemps} temp file(s)`);
    for (const q of report.quarantined) console.log(`  quarantined ${q.file}: ${q.reason}`);
    console.log(
      `repair: ${report.kept} segments kept (${report.rows} rows), ` +
        `${report.quarantined.length} quarantined, ${report.problems.length} remaining problem(s)` +
        `${report.quarantined.length > 0 ? ` — see ${path.join(dir, 'quarantine')}` : ''}`,
    );
    if (report.problems.length > 0) {
      for (const p of report.problems.slice(0, 10)) console.log(`  - ${p}`);
      process.exitCode = 1;
    }
  } finally {
    await release();
  }
}

async function cmdStats(flags: Record<string, string>): Promise<void> {
  const store = await VectorStore.open({ dir: flags.dir ?? 'data', workers: n(flags.workers, 0) });
  console.log(JSON.stringify(store.stats(), null, 2));
  await store.close();
}

async function cmdSearch(flags: Record<string, string>): Promise<void> {
  const store = await VectorStore.open({ dir: flags.dir ?? 'data', workers: n(flags.workers, 0) });
  const opts: Record<string, unknown> = { k: n(flags.k, 5) };
  if (flags.text) opts.text = flags.text;
  if (flags.vector) opts.vector = JSON.parse(await fsp.readFile(flags.vector, 'utf8'));
  if (flags.hybrid) opts.hybrid = n(flags.hybrid, 1);
  if (flags.mmr) opts.mmr = n(flags.mmr, 0);
  if (flags.rescore) opts.rescore = n(flags.rescore, 8);
  if (flags.int8) opts.int8 = flags.int8 !== 'false';
  const res = await store.search(opts as never);
  console.log(JSON.stringify(res, null, 2));
  await store.close();
}

async function main(): Promise<void> {
  const { cmd, flags } = parseFlags(process.argv.slice(2));
  switch (cmd) {
    case 'demo':
      return cmdDemo(flags);
    case 'ingest':
      return cmdIngest(flags);
    case 'reindex':
      return cmdReindex(flags);
    case 'compact':
      return cmdCompact(flags);
    case 'stats':
      return cmdStats(flags);
    case 'delete':
      return cmdDelete(flags);
    case 'count':
      return cmdCount(flags);
    case 'verify':
      return cmdVerify(flags);
    case 'backup':
      return cmdBackup(flags);
    case 'restore':
      return cmdRestore(flags);
    case 'repair':
      return cmdRepair(flags);
    case 'snapshot':
      return cmdSnapshot(flags);
    case 'search':
      return cmdSearch(flags);
    default:
      console.log(
        'usage: cli <demo|ingest|reindex|compact|stats|search> [--flags]\n' +
          '  demo    --out data --count 5000 --dim 128 --segments 5 [--binary] [--quantize] [--clusters 24] [--spread 0.35]\n' +
          '  ingest  --in corpus.jsonl --out data [--batch 5000] [--quantize int8|binary|false]\n' +
          '  reindex --dir data\n' +
          '  compact --dir data [--min 5000] [--purge false]\n' +
          '  delete  --dir data [--ids a,b] [--filter \'{"lang":"hi"}\']\n' +
          '  count   --dir data [--filter \'{"lang":"en"}\']\n' +
          '  verify  --dir data                       integrity check every file + count\n' +
          '  snapshot --dir data [--out snap] [--retries 3]   consistent copy while running\n' +
          '  backup  --dir data [--out backups/TS] [--keep 7]  one-shot backup + retention\n' +
          '  restore --from backups/TS --dir data [--force]     restore a snapshot\n' +
          '  repair  --dir data                                clean temps, quarantine bad segments, rebuild manifest\n' +
          '  stats   --dir data [--workers 2]\n' +
          '  search  --dir data --text "invoice" --k 5 [--rescore 8]',
      );
      if (cmd) process.exitCode = 1;
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
