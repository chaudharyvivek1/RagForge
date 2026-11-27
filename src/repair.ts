/**
 * Repair: what to run after a hard crash or a half-copied directory.
 *
 *   1. sweep stray `.tmp` files (an interrupted write)
 *   2. quarantine segment files that cannot be parsed, with their sidecars
 *   3. rebuild `manifest.json` from the segments that survived
 *   4. re-verify the result
 *
 * Nothing is deleted: unreadable files move to `quarantine/` so a human can look
 * at them. The manifest is always rebuilt last, so a failed repair leaves the
 * previous manifest in place rather than a half-written one.
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { verifyCopy } from './backup';
import { cleanTempFiles } from './fsutil';
import { defaultNlist } from './segment';
import { readManifest, writeManifest } from './store';
import type { Manifest, ManifestSegmentEntry, Metric, SegmentFile } from './types';

export interface RepairReport {
  sweptTemps: number;
  kept: number;
  quarantined: { file: string; reason: string }[];
  problems: string[];
  segments: number;
  rows: number;
}

export async function repairDirectory(dir: string): Promise<RepairReport> {
  const segDir = path.join(dir, 'segments');
  const quarantine = path.join(dir, 'quarantine');
  const swept = await cleanTempFiles(segDir);

  // start from the old manifest when it is readable, so entries keep their bytes
  let previous: Manifest | null = null;
  try {
    previous = await readManifest(dir);
  } catch {
    previous = null;
  }
  const previousById = new Map((previous?.segments ?? []).map((e) => [e.id, e]));

  let files: string[] = [];
  try {
    files = (await fsp.readdir(segDir)).filter((f) => f.endsWith('.json')).sort();
  } catch {
    files = [];
  }

  const segments: ManifestSegmentEntry[] = [];
  const quarantined: { file: string; reason: string }[] = [];
  let dim = previous?.dim ?? 0;
  let metric: Metric = previous?.metric ?? 'cosine';
  let rows = 0;

  for (const name of files) {
    const full = path.join(segDir, name);
    try {
      const file = JSON.parse(await fsp.readFile(full, 'utf8')) as SegmentFile;
      if (!Array.isArray(file.docs) || file.docs.length === 0) throw new Error('no docs array');
      if (typeof file.dim !== 'number' || file.dim <= 0) throw new Error('no dim');
      dim = dim || file.dim;
      metric = file.metric ?? metric;
      const id = file.id ?? path.basename(name, '.json');
      const stat = await fsp.stat(full);
      const known = previousById.get(id);
      segments.push({
        id,
        path: path.join('segments', name),
        count: file.docs.length,
        dim: file.dim,
        metric: file.metric ?? metric,
        nlist: file.cells ? file.cells.length : defaultNlist(file.docs.length),
        centroids: (file.cells ?? []).map((c) => c.c),
        bytes: stat.size,
        createdAt: file.createdAt ?? known?.createdAt,
        quantized: !!file.codesFile || !!file.bitsFile,
        binary: !!file.bitsFile,
        indexedFields: known?.indexedFields,
      });
      rows += file.docs.length;
    } catch (err) {
      await fsp.mkdir(quarantine, { recursive: true });
      await fsp.rename(full, path.join(quarantine, name)).catch(() => undefined);
      for (const ext of ['.vec', '.i8', '.b1', '.idx', '.del']) {
        const side = path.join(segDir, name.replace(/\.json$/, ext));
        if (fs.existsSync(side)) await fsp.rename(side, path.join(quarantine, path.basename(side))).catch(() => undefined);
      }
      quarantined.push({ file: name, reason: (err as Error).message.slice(0, 80) });
    }
  }

  const manifest: Manifest = {
    version: 1,
    dim,
    metric,
    updatedAt: new Date().toISOString(),
    segments,
  };
  await writeManifest(dir, manifest);
  const problems = await verifyCopy(dir).catch((err: unknown) => [String(err)]);

  return { sweptTemps: swept.length, kept: segments.length, quarantined, problems, segments: segments.length, rows };
}
