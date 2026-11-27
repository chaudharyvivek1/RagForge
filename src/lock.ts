/**
 * Cross-process writer lock.
 *
 * The in-process write queue stops two requests in the same process from
 * interleaving a manifest swap. It does nothing about two *processes* pointed at
 * the same directory, which is why the README says "one writer per directory".
 * This file turns that rule into an enforced check.
 *
 *   data/.writer.lock  {"pid": 4711, "host": "web-1", "ts": 1700000000000}
 *
 * Rules:
 *  - advisory and cooperative: a process that does not take it can still write.
 *  - a lock held by a live process on this host refuses a second writer,
 *    including a second store in the same process.
 *  - a lock from a dead pid, another host, or older than `STALE_MS` is taken over.
 *
 * Not a distributed lock: on shared storage across hosts two hosts can both
 * believe they hold it. One writer per directory is still the rule.
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export interface LockInfo {
  pid: number;
  host: string;
  ts: number;
  dir: string;
}

export class WriterLockError extends Error {
  readonly holder: LockInfo;
  constructor(message: string, holder: LockInfo) {
    super(message);
    this.name = 'WriterLockError';
    this.holder = holder;
  }
}

const STALE_MS = 120_000;

function lockPath(dir: string): string {
  return path.join(dir, '.writer.lock');
}

function alive(pid: number): boolean {
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function readLock(dir: string): Promise<LockInfo | null> {
  try {
    const info = JSON.parse(await fsp.readFile(lockPath(dir), 'utf8')) as LockInfo;
    if (typeof info.pid !== 'number' || typeof info.ts !== 'number') return null;
    return info;
  } catch {
    return null;
  }
}

/** Take the writer lock. Returns a release function; call it on shutdown. */
export async function acquireWriterLock(dir: string): Promise<() => Promise<void>> {
  await fsp.mkdir(dir, { recursive: true });
  const p = lockPath(dir);
  const host = os.hostname();
  const now = Date.now();

  const existing = await readLock(dir);
  if (existing) {
    const sameHost = existing.host === host;
    const stale = now - existing.ts > STALE_MS;
    // A second writer in the same process is just as unsafe as another process:
    // two stores would swap the manifest under each other.
    if (sameHost && alive(existing.pid) && !stale) {
      throw new WriterLockError(
        `another process is writing to ${dir} (pid ${existing.pid} on ${existing.host}); ` +
          'one writer per directory — point the second process at its own directory',
        existing,
      );
    }
  }

  const info: LockInfo = { pid: process.pid, host, ts: now, dir };
  const tmp = `${p}.${process.pid}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(info));
  await fsp.rename(tmp, p);

  let released = false;
  return async (): Promise<void> => {
    if (released) return;
    released = true;
    const held = await readLock(dir);
    if (held && held.pid === process.pid && held.host === host) await fsp.rm(p, { force: true });
  };
}

export async function readWriterLock(dir: string): Promise<LockInfo | null> {
  return readLock(dir);
}

export function writerLockExists(dir: string): boolean {
  return fs.existsSync(lockPath(dir));
}
