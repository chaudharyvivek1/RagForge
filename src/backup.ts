/**
 * Backups: a consistent copy of the directory, and restore.
 *
 * The database is a directory, so a backup is a copy of the files one manifest
 * references. Segments are immutable, but `update` rewrites a segment's JSON,
 * deletes write `.del`, and indexes are sidecars — so a copy that overlaps a
 * write can mix two moments. `snapshotTo` therefore re-reads the manifest after
 * copying and retries if it moved, then verifies the copy.
 *
 * The server can run this on a timer (`--backup-dir`, `--backup-interval-min`,
 * `--backup-keep`), which is the answer to "if the machine dies I still have my
 * data": the live directory plus N recent copies on another disk.
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { readManifest } from './store';
import { syncDir } from './fsutil';
import type { Manifest, SegmentFile } from './types';

const SIDECARS = ['.json', '.vec', '.i8', '.b1', '.idx', '.del'] as const;

export interface SnapshotResult {
  out: string;
  segments: number;
  bytes: number;
  attempts: number;
  problems: string[];
}

/** Copy exactly what one manifest references, retrying if a write lands mid-copy. */
export async function snapshotTo(dir: string, out: string, attempts = 3): Promise<SnapshotResult> {
  for (let attempt = 1; attempt <= attempts; attempt++) {
    await fsp.rm(out, { recursive: true, force: true });
    await fsp.mkdir(path.join(out, 'segments'), { recursive: true });

    const manifest = await readManifest(dir);
    await fsp.copyFile(path.join(dir, 'manifest.json'), path.join(out, 'manifest.json'));

    let bytes = 0;
    for (const entry of manifest.segments) {
      const base = path.basename(entry.path, '.json');
      for (const ext of SIDECARS) {
        const src = path.join(dir, 'segments', `${base}${ext}`);
        if (!fs.existsSync(src)) continue;
        const dst = path.join(out, 'segments', `${base}${ext}`);
        await fsp.copyFile(src, dst);
        bytes += (await fsp.stat(dst)).size;
      }
    }
    await syncDir(out);

    const after = await readManifest(dir);
    if (after.updatedAt !== manifest.updatedAt) continue; // a write landed during the copy

    const problems = await verifyCopy(out);
    if (problems.length > 0) {
      return { out, segments: manifest.segments.length, bytes, attempts: attempt, problems };
    }
    return { out, segments: manifest.segments.length, bytes, attempts: attempt, problems: [] };
  }
  return { out, segments: 0, bytes: 0, attempts, problems: ['the directory kept changing during the copy'] };
}

/** Structural check of a copy (or of a live directory): counts and file sizes. */
export async function verifyCopy(dir: string): Promise<string[]> {
  const problems: string[] = [];
  const manifest = JSON.parse(await fsp.readFile(path.join(dir, 'manifest.json'), 'utf8')) as Manifest;
  for (const entry of manifest.segments) {
    const p = path.join(dir, entry.path);
    if (!fs.existsSync(p)) {
      problems.push(`${entry.id}: missing ${entry.path}`);
      continue;
    }
    let seg: SegmentFile;
    try {
      seg = JSON.parse(await fsp.readFile(p, 'utf8')) as SegmentFile;
    } catch (err) {
      problems.push(`${entry.id}: unreadable segment file (${(err as Error).message.slice(0, 60)})`);
      continue;
    }
    if (!Array.isArray(seg.docs)) {
      problems.push(`${entry.id}: segment file has no docs array`);
      continue;
    }
    if (seg.docs.length !== entry.count) {
      problems.push(`${entry.id}: ${seg.docs.length} docs, manifest says ${entry.count}`);
    }
    for (const [key, ext] of [
      ['vectorsFile', '.vec'],
      ['codesFile', '.i8'],
      ['bitsFile', '.b1'],
      ['indexFile', '.idx'],
    ] as const) {
      const file = (seg as unknown as Record<string, string | undefined>)[key];
      if (!file) continue;
      const sp = path.join(dir, 'segments', file);
      if (!fs.existsSync(sp)) {
        problems.push(`${entry.id}: ${ext} sidecar ${file} is missing`);
        continue;
      }
      const size = (await fsp.stat(sp)).size;
      if (ext === '.vec' && size !== seg.docs.length * seg.dim * 4) {
        problems.push(`${entry.id}: ${file} is ${size} bytes, expected ${seg.docs.length * seg.dim * 4}`);
      }
      if (ext === '.i8' && size !== seg.docs.length * seg.dim) {
        problems.push(`${entry.id}: ${file} is ${size} bytes, expected ${seg.docs.length * seg.dim}`);
      }
    }
  }
  return problems;
}

/**
 * Restore a snapshot into a target directory. Refuses to overwrite a non-empty
 * target unless `force` is set, because the obvious mistake here is restoring
 * last week's copy over today's data.
 */
export async function restoreFrom(snapshot: string, target: string, force = false): Promise<{ segments: number; bytes: number }> {
  const exists = fs.existsSync(target);
  if (exists && !force) {
    const entries = await fsp.readdir(target);
    if (entries.length > 0) {
      throw new Error(`${target} is not empty — pass --force to overwrite it`);
    }
  }
  const problems = await verifyCopy(snapshot);
  if (problems.length > 0) {
    throw new Error(`snapshot is not intact (${problems.length} problem(s)): ${problems[0]}`);
  }

  await fsp.rm(target, { recursive: true, force: true });
  await fsp.mkdir(path.join(target, 'segments'), { recursive: true });
  await fsp.copyFile(path.join(snapshot, 'manifest.json'), path.join(target, 'manifest.json'));
  let bytes = 0;
  let segments = 0;
  for (const name of await fsp.readdir(path.join(snapshot, 'segments'))) {
    const src = path.join(snapshot, 'segments', name);
    const dst = path.join(target, 'segments', name);
    await fsp.copyFile(src, dst);
    bytes += (await fsp.stat(dst)).size;
    if (name.endsWith('.json')) segments++;
  }
  await syncDir(target);
  await syncDir(path.join(target, 'segments'));
  return { segments, bytes };
}

/** Delete all but the newest `keep` snapshots in a backup directory. */
export async function pruneBackups(backupDir: string, keep: number): Promise<string[]> {
  let names: string[];
  try {
    names = (await fsp.readdir(backupDir)).filter((n) => !n.startsWith('.')).sort();
  } catch {
    return [];
  }
  const remove = names.slice(0, Math.max(0, names.length - keep));
  for (const name of remove) await fsp.rm(path.join(backupDir, name), { recursive: true, force: true });
  return remove;
}

export function stamp(date = new Date()): string {
  return date.toISOString().replace(/[:.]/g, '-').replace('Z', '');
}
