/**
 * Durable writes.
 *
 * `writeFile` + `rename` gives you *atomicity* — a reader never sees a half
 * written file. It does not give you *durability*: the rename can land in the
 * directory entry while the file's data is still in the page cache, so a power
 * cut leaves a correctly named, zero-length file. That is the failure mode this
 * module removes, at the cost of one fsync per write (~1-5 ms on the boxes we
 * measured).
 *
 * Every path that mutates the database goes through here:
 *
 *   manifest.json        writeFileDurable + renameDurable (also fsyncs the dir)
 *   seg-XXXX.json        writeFileDurable + renameDurable
 *   .vec .i8 .b1 .idx    writeFileDurable (written once, never renamed)
 *   .del                 writeFileDurable + renameDurable
 *
 * Set `RAGFORGE_FSYNC=off` (or `durability: 'none'`) for a bulk ingest where you can
 * afford to re-run the load; everything else should keep it on.
 */

import fsp from 'node:fs/promises';
import path from 'node:path';

let fsyncEnabled = process.env.RAGFORGE_FSYNC !== 'off' && process.env.RAGFORGE_FSYNC !== '0';

export function setDurability(on: boolean): void {
  fsyncEnabled = on;
}

export function durabilityEnabled(): boolean {
  return fsyncEnabled;
}

/** Write a file and flush it to the device before returning. */
export async function writeFileDurable(file: string, data: string | Uint8Array): Promise<void> {
  const fh = await fsp.open(file, 'w');
  try {
    await fh.writeFile(data);
    if (fsyncEnabled) await fh.sync();
  } finally {
    await fh.close();
  }
}

/** fsync a directory so a rename inside it survives a power cut. */
export async function syncDir(dir: string): Promise<void> {
  if (!fsyncEnabled) return;
  let fh;
  try {
    fh = await fsp.open(dir, 'r');
    await fh.sync();
  } catch {
    // some filesystems refuse to open a directory for sync; the data fsync still
    // happened, so this is best effort rather than fatal
  } finally {
    await fh?.close();
  }
}

/** Write to a temp name, flush, rename, flush the directory. */
export async function writeFileAtomicDurable(file: string, data: string | Uint8Array): Promise<void> {
  const dir = path.dirname(file);
  const tmp = `${file}.${process.pid}.${Date.now().toString(36)}.tmp`;
  await writeFileDurable(tmp, data);
  await fsp.rename(tmp, file);
  await syncDir(dir);
}

/** Remove stray temp files left by a writer that died mid-write. */
export async function cleanTempFiles(dir: string): Promise<string[]> {
  const removed: string[] = [];
  let entries: string[] = [];
  try {
    entries = await fsp.readdir(dir);
  } catch {
    return removed;
  }
  for (const name of entries) {
    if (!name.endsWith('.tmp')) continue;
    await fsp.rm(path.join(dir, name), { force: true });
    removed.push(name);
  }
  return removed;
}
