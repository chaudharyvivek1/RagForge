/**
 * HTTP server: one process, one port, many concurrent queries.
 *
 *   GET  /health              liveness, no store access
 *   GET  /ready               readiness: manifest loaded, segments open
 *   GET  /stats               rows, live rows, segments, memory, load time
 *   GET  /segments            the router table
 *   GET  /segment/:id         preview the docs in one segment file
 *   GET  /metrics             Prometheus text
 *   GET  /filters             the filter + sort DSL, versioned (portable)
 *   POST /filters/validate    { filter } -> ok / 400 with the exact path
 *   POST /search              { vector|text, k, offset, filter, sort, select, ... }
 *   POST /search/batch        { queries: [...], k }
 *   POST /count               { filter }
 *   POST /upsert              { docs: [...], vectors: [[...]], quantize? }
 *   POST /update              { ids | filter, meta?, text? }
 *   POST /delete              { ids | filter }
 *
 * Run:  node dist/src/server.js --dir data --port 8080 --workers 2 \
 *         --keys '{"sk_live_abc":{"scope":"rw","rps":200},"sk_read":{"scope":"ro"}}'
 */

import http from 'node:http';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { pruneBackups, snapshotTo, stamp } from './backup';
import { FILTER_VERSION, FilterError, validateFilter } from './filter';
import { SortError, parseSort } from './sort';
import { VectorStore } from './store';
import type { DocRecord, SearchOptions } from './types';

const DEFAULT_MAX_BODY = 64 * 1024 * 1024;
const DEFAULT_MAX_INFLIGHT = 1024;

export interface KeyConfig {
  /** ro = search/count only, rw = everything */
  scope?: 'ro' | 'rw';
  /**
   * The tenant this key may read and write. When set, the server injects this
   * value into every filter and refuses a request that asks for another one — a
   * client cannot widen its own access by editing the body.
   */
  tenant?: string;
  /** requests per second for this key; falls back to the server default */
  rps?: number;
  name?: string;
}

export interface ServerOptions {
  dir: string;
  port: number;
  host: string;
  workers: number;
  /** key -> config. Empty/undefined disables auth (dev mode). */
  keys?: Record<string, KeyConfig>;
  /** legacy single token, treated as one rw key */
  token?: string;
  /** default requests per second per key; 0 = unlimited */
  rateLimit?: number;
  cors?: string;
  maxBody?: number;
  maxInflight?: number;
  logRequests?: boolean;
  /** refuse to start when no API keys are configured */
  requireAuth?: boolean;
  /** directory that receives periodic snapshots; enables backups when set */
  backupDir?: string;
  /** minutes between snapshots (default 60) */
  backupIntervalMin?: number;
  /** snapshots to keep (default 7) */
  backupKeep?: number;
  /** append-only JSONL audit trail of writes and refused requests */
  auditLog?: string;
  /**
   * When set, every read/write must scope itself to this payload field, and
   * every upserted doc must carry it. Turns "remember to filter by tenant" into
   * a 400 instead of a data leak.
   */
  tenantField?: string;
}

interface Bucket {
  tokens: number;
  last: number;
}

/** A 403: the caller is authenticated but not allowed to do this. */
export class ForbiddenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ForbiddenError';
  }
}

export interface Metrics {
  requests: Map<string, number>;
  statuses: Map<string, number>;
  queryCount: number;
  queryMsTotal: number;
  errors: number;
  startedAt: number;
}

function newMetrics(): Metrics {
  return { requests: new Map(), statuses: new Map(), queryCount: 0, queryMsTotal: 0, errors: 0, startedAt: Date.now() };
}

function bump(map: Map<string, number>, key: string): void {
  map.set(key, (map.get(key) ?? 0) + 1);
}

function parseFlags(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      out[key] = next;
      i++;
    } else {
      out[key] = 'true';
    }
  }
  return out;
}

function readBody(req: http.IncomingMessage, limit: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error(`body larger than ${limit} bytes`));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function num(v: unknown, fallback: number): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function toSearchOptions(raw: Record<string, unknown>): SearchOptions {
  const opts: SearchOptions = { k: Math.max(1, Math.min(1000, num(raw.k, 10))) };
  if (Array.isArray(raw.vector)) opts.vector = raw.vector as number[];
  if (typeof raw.text === 'string') opts.text = raw.text;
  if (typeof raw.metric === 'string') opts.metric = raw.metric as SearchOptions['metric'];
  if (raw.topSegments !== undefined) opts.topSegments = num(raw.topSegments, 0);
  if (raw.topCells !== undefined) opts.topCells = num(raw.topCells, 0);
  if (raw.exact !== undefined) opts.exact = Boolean(raw.exact);
  if (raw.hybrid !== undefined) opts.hybrid = num(raw.hybrid, 1);
  if (raw.mmr !== undefined) opts.mmr = num(raw.mmr, 0);
  if (raw.minScore !== undefined) opts.minScore = num(raw.minScore, -Infinity);
  if (raw.includeVectors !== undefined) opts.includeVectors = Boolean(raw.includeVectors);
  if (raw.offset !== undefined) opts.offset = Math.max(0, num(raw.offset, 0));
  if (raw.sortLimit !== undefined) opts.sortLimit = Math.max(1, num(raw.sortLimit, 20_000));
  if (raw.rescore !== undefined) opts.rescore = Math.max(0, num(raw.rescore, 128));
  if (raw.filter !== undefined && raw.filter !== null) {
    if (typeof raw.filter !== 'object' || Array.isArray(raw.filter)) {
      throw new FilterError(`must be a JSON object, got ${Array.isArray(raw.filter) ? 'an array' : typeof raw.filter}`, 'filter');
    }
    opts.filter = raw.filter as Record<string, unknown>;
  }
  if (raw.sort !== undefined) {
    parseSort(raw.sort); // throws SortError -> 400 before any scanning
    opts.sort = raw.sort;
  }
  if (raw.select !== undefined) {
    if (!Array.isArray(raw.select) || raw.select.some((f) => typeof f !== 'string')) {
      throw new Error('select must be an array of field names');
    }
    opts.select = (raw.select as string[]).slice(0, 32);
  }
  if (typeof raw.quantize === 'string') {
    const mode = raw.quantize;
    if (mode === 'auto' || mode === 'binary' || mode === 'int8' || mode === 'off') opts.quantize = mode;
  }
  return opts;
}

export async function createServer(
  opts: ServerOptions,
): Promise<{ server: http.Server; store: VectorStore; metrics: Metrics }> {
  const store = await VectorStore.open({ dir: opts.dir, workers: opts.workers, writer: true });
  const metrics = newMetrics();
  const maxBody = opts.maxBody ?? DEFAULT_MAX_BODY;
  const maxInflight = opts.maxInflight ?? DEFAULT_MAX_INFLIGHT;
  const logRequests = opts.logRequests !== false;

  const tenantField = opts.tenantField;

  /**
   * Resolve the tenant for this request. A tenant bound to the API key always
   * wins: a mismatch is an explicit 403 rather than a silent override.
   */
  const scopedFilter = (
    filter: Record<string, unknown> | undefined,
    keyTenant: string,
    what: string,
  ): Record<string, unknown> | undefined => {
    if (!tenantField) return filter;
    if (keyTenant) {
      const asked = filter?.[tenantField];
      if (asked !== undefined && String(asked) !== keyTenant) {
        throw new ForbiddenError(
          `${what}: this key is bound to tenant "${keyTenant}" and cannot read "${String(asked)}"`,
        );
      }
      return { ...(filter ?? {}), [tenantField]: keyTenant };
    }
    if (!filter || filter[tenantField] === undefined) {
      throw new Error(
        `${what} must include the tenant filter {"${tenantField}": <value>} (server runs with --tenant-field ${tenantField})`,
      );
    }
    return filter;
  };

  const keyTenantOf = (req: http.IncomingMessage): string =>
    (req as http.IncomingMessage & { keyTenant?: string }).keyTenant ?? '';

  const keys = new Map<string, Required<KeyConfig>>();
  // keys written as "sha256:<hex>" are stored hashed, so a leaked config file or
  // a log line cannot be replayed as a credential
  const hashedKeys = new Map<string, Required<KeyConfig>>();
  for (const [key, cfg] of Object.entries(opts.keys ?? {})) {
    const resolved: Required<KeyConfig> = {
      scope: cfg.scope ?? 'rw',
      rps: cfg.rps ?? opts.rateLimit ?? 0,
      name: cfg.name ?? '',
      tenant: cfg.tenant ?? '',
    };
    const hash = /^sha256:([0-9a-f]{64})$/i.exec(key);
    if (hash) hashedKeys.set(hash[1].toLowerCase(), resolved);
    else keys.set(key, resolved);
  }
  if (opts.token && keys.size === 0 && hashedKeys.size === 0) {
    keys.set(opts.token, { scope: 'rw', rps: opts.rateLimit ?? 0, name: 'token', tenant: '' });
  }
  const sha256 = (value: string): string => crypto.createHash('sha256').update(value).digest('hex');
  const sameHex = (a: string, b: string): boolean => {
    const ba = Buffer.from(a, 'hex');
    const bb = Buffer.from(b, 'hex');
    return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
  };
  /** Resolve a presented token to its config, in constant time. */
  const resolveKey = (token: string): Required<KeyConfig> | undefined => {
    if (token.length === 0) return undefined;
    if (hashedKeys.size > 0) {
      const digest = sha256(token);
      for (const [hash, cfg] of hashedKeys) if (sameHex(hash, digest)) return cfg;
    }
    for (const [plain, cfg] of keys) {
      if (plain.length !== token.length) continue;
      if (crypto.timingSafeEqual(Buffer.from(plain), Buffer.from(token))) return cfg;
    }
    return undefined;
  };
  const keyCount = keys.size + hashedKeys.size;
  if (opts.requireAuth && keyCount === 0) {
    throw new Error('--require-auth is set but no API keys are configured (use --keys or RAGFORGE_KEYS)');
  }
  // Wildcard CORS is a development default: with keys configured and no explicit
  // --cors, no cross-origin header is sent at all.
  const cors = opts.cors ?? (keyCount > 0 ? '' : '*');
  const buckets = new Map<string, Bucket>();

  function takeToken(keyId: string, rps: number): boolean {
    if (rps <= 0) return true;
    const now = Date.now();
    let b = buckets.get(keyId);
    if (!b) {
      b = { tokens: rps, last: now };
      buckets.set(keyId, b);
    }
    const elapsed = (now - b.last) / 1000;
    if (elapsed > 0) {
      b.tokens = Math.min(rps, b.tokens + elapsed * rps);
      b.last = now;
    }
    if (b.tokens < 1) return false;
    b.tokens -= 1;
    return true;
  }

  const auditPath = opts.auditLog;
  const audit = (entry: Record<string, unknown>): void => {
    if (!auditPath) return;
    const line = `${JSON.stringify({ ts: new Date().toISOString(), ...entry })}\n`;
    // fire and forget: an audit write must never block or fail a request
    void fsp.appendFile(auditPath, line, 'utf8').catch(() => undefined);
  };

  let inflight = 0;

  const server = http.createServer((req, res) => {
    const started = performance.now();
    const requestId = (req.headers['x-request-id'] as string) ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    const pathname = url.pathname.replace(/\/+$/, '') || '/';
    const method = req.method ?? 'GET';

    const headers: Record<string, string> = {
      'content-type': 'application/json; charset=utf-8',
      'access-control-allow-headers': 'content-type, authorization, x-request-id',
      'access-control-allow-methods': 'GET, POST, OPTIONS',
      'access-control-expose-headers': 'x-request-id',
      'x-request-id': requestId,
      'cache-control': 'no-store',
    };

    if (cors) headers['access-control-allow-origin'] = cors;
    const send = (status: number, body: unknown): void => {
      const text = typeof body === 'string' ? body : JSON.stringify(body);
      headers['content-length'] = String(Buffer.byteLength(text));
      if (typeof body === 'string') headers['content-type'] = 'text/plain; charset=utf-8';
      res.writeHead(status, headers);
      res.end(text);
      bump(metrics.statuses, String(status));
      bump(metrics.requests, `${method} ${pathname}`);
      if (logRequests) {
        console.log(
          JSON.stringify({
            ts: new Date().toISOString(),
            id: requestId,
            method,
            path: pathname,
            status,
            ms: Math.round((performance.now() - started) * 1000) / 1000,
            key: (req as http.IncomingMessage & { keyId?: string }).keyId ?? null,
          }),
        );
      }
    };

    if (method === 'OPTIONS') {
      const preflight: Record<string, string> = {
        'access-control-allow-headers': 'content-type, authorization, x-request-id',
        'access-control-allow-methods': 'GET, POST, OPTIONS',
        'access-control-max-age': '86400',
        'x-request-id': requestId,
      };
      if (cors) preflight['access-control-allow-origin'] = cors;
      res.writeHead(204, preflight);
      res.end();
      return;
    }

    // ---- auth + rate limit ----
    if (keyCount > 0) {
      const auth = req.headers.authorization ?? '';
      const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
      const cfg = resolveKey(token);
      if (!cfg) {
        audit({ event: 'auth_failed', path: pathname, ip: req.socket.remoteAddress ?? '', requestId });
        send(401, { error: 'unauthorized', requestId });
        return;
      }
      (req as http.IncomingMessage & { keyId?: string }).keyId = cfg.name || token.slice(0, 8);
      (req as http.IncomingMessage & { keyTenant?: string }).keyTenant = cfg.tenant;
      const isWrite = method === 'POST' && ['/upsert', '/update', '/delete'].includes(pathname);
      if (isWrite && cfg.scope !== 'rw') {
        audit({ event: 'scope_denied', key: cfg.name || token.slice(0, 8), path: pathname, requestId });
        send(403, { error: 'this key is read-only', requestId });
        return;
      }
      if (!takeToken(token, cfg.rps)) {
        headers['retry-after'] = '1';
        send(429, { error: 'rate limit exceeded', rps: cfg.rps, requestId });
        return;
      }
    }

    const handle = async (): Promise<void> => {
      // ---------- GET ----------
      if (method === 'GET') {
        if (pathname === '/health') {
          send(200, { ok: true, uptimeMs: Date.now() - metrics.startedAt, requestId });
          return;
        }
        if (pathname === '/ready') {
          const s = store.stats() as { segments: number };
          if (s.segments === 0) send(503, { ready: false, reason: 'no segments loaded' });
          else send(200, { ready: true, segments: s.segments });
          return;
        }
        if (pathname === '/metrics') {
          send(200, renderMetrics(metrics, store));
          return;
        }
        if (pathname === '/filters') {
          send(200, filterDocs());
          return;
        }
        if (pathname === '/index') {
          const st = store.stats() as { indexedFields?: string[]; indexedSegments?: number; segments?: number };
          send(200, {
            payload: {
              indexedFields: st.indexedFields ?? [],
              indexedSegments: st.indexedSegments ?? 0,
              segments: st.segments ?? 0,
              answerable: 'equality and $in on an indexed field (including inside $and)',
              notAnswerable: 'range, $regex, $contains, $or, $nor, $not — those fall back to a scan',
              idLookup: true,
            },
            vector: { index: 'IVF cells per segment', jump: 'centroid -> cell -> rows' },
          });
          return;
        }
        if (pathname === '/' || pathname === '/help') {
          send(200, {
            name: 'ragforge',
            filterVersion: FILTER_VERSION,
            endpoints: {
              'GET /health': 'liveness',
              'GET /ready': 'readiness (503 until segments are loaded)',
              'GET /stats': 'rows, live rows, deleted rows, memory',
              'GET /segments': 'router table',
              'GET /segment/:id?offset&limit': 'preview docs of one segment',
              'GET /metrics': 'Prometheus text',
              'GET /filters': 'filter + sort DSL, versioned',
              'GET /index': 'what the payload index can answer, and what it cannot',
              'POST /lookup': '{ ids: [...] } -> docs by id, no vector work',
              'POST /filters/validate': '{ filter } -> ok or 400 with path',
              'POST /search': '{ vector|text, k, offset, filter, sort, select, hybrid, mmr, exact }',
              'POST /search/batch': '{ queries: [...], k }',
              'POST /count': '{ filter }',
              'POST /upsert': '{ docs, vectors, quantize? }',
              'POST /update': '{ ids|filter, meta?, text? }',
              'POST /delete': '{ ids|filter }',
            },
          });
          return;
        }
        if (pathname === '/stats') {
          send(200, store.stats());
          return;
        }
        if (pathname === '/segments') {
          send(200, {
            dim: store.manifest.dim,
            metric: store.manifest.metric,
            updatedAt: store.manifest.updatedAt,
            segments: store.manifest.segments.map((s) => ({
              id: s.id,
              path: s.path,
              rows: s.count,
              nlist: s.nlist,
              bytes: s.bytes ?? 0,
              quantized: s.quantized ?? false,
              binary: s.binary ?? false,
              createdAt: s.createdAt,
            })),
          });
          return;
        }
        const m = /^\/segment\/([\w-]+)$/.exec(pathname);
        if (m) {
          const offset = Math.max(0, num(url.searchParams.get('offset'), 0));
          const limit = Math.max(1, Math.min(200, num(url.searchParams.get('limit'), 20)));
          const peek = await store.peekSegment(m[1], offset, limit);
          if (!peek) {
            send(404, { error: `no segment ${m[1]}` });
            return;
          }
          send(200, { segment: peek.entry.id, rows: peek.entry.count, offset, docs: peek.docs });
          return;
        }
        send(404, { error: `no route for GET ${pathname}` });
        return;
      }

      // ---------- POST ----------
      if (method === 'POST') {
        const body = await readBody(req, maxBody);
        let raw: Record<string, unknown> = {};
        if (body.trim().length > 0) {
          try {
            raw = JSON.parse(body) as Record<string, unknown>;
          } catch (err) {
            send(400, { error: `invalid JSON body: ${(err as Error).message}` });
            return;
          }
        }

        if (pathname === '/filters/validate') {
          try {
            validateFilter(raw.filter ?? raw, 'filter');
            parseSort(raw.sort);
            send(200, { valid: true, filterVersion: FILTER_VERSION });
          } catch (err) {
            send(400, { valid: false, error: (err as Error).message });
          }
          return;
        }

        if (pathname === '/search') {
          const opts2 = toSearchOptions(raw);
          opts2.filter = scopedFilter(opts2.filter, keyTenantOf(req), 'search');
          const out = await store.search(opts2);
          metrics.queryCount++;
          metrics.queryMsTotal += out.timings.total;
          send(200, out);
          return;
        }

        if (pathname === '/search/batch') {
          const list = raw.queries;
          if (!Array.isArray(list) || list.length === 0) {
            send(400, { error: 'body.queries must be a non-empty array' });
            return;
          }
          if (list.length > 4096) {
            send(400, { error: 'max 4096 queries per batch' });
            return;
          }
          const k = raw.k !== undefined ? num(raw.k, 10) : undefined;
          const optsList = list.map((q) => {
            const o = toSearchOptions(q as Record<string, unknown>);
            if (k !== undefined) o.k = Math.max(1, Math.min(1000, k));
            o.filter = scopedFilter(o.filter, keyTenantOf(req), 'every batch query');
            return o;
          });
          const t0 = performance.now();
          const results = await store.searchMany(optsList);
          metrics.queryCount += results.length;
          for (const r of results) metrics.queryMsTotal += r.timings.total;
          send(200, { results, count: results.length, totalMs: Math.round((performance.now() - t0) * 1000) / 1000 });
          return;
        }

        if (pathname === '/lookup') {
          const ids = Array.isArray(raw.ids) ? (raw.ids as unknown[]).map(String) : null;
          if (!ids || ids.length === 0) {
            send(400, { error: 'body.ids must be a non-empty array of document ids' });
            return;
          }
          if (ids.length > 10_000) {
            send(400, { error: 'max 10000 ids per lookup' });
            return;
          }
          if (tenantField) {
            const keyTenant = keyTenantOf(req);
            const asked = raw.tenant;
            if (keyTenant && asked !== undefined && String(asked) !== keyTenant) {
              send(403, { error: `this key is bound to tenant "${keyTenant}" and cannot read "${String(asked)}"` });
              return;
            }
            const want = keyTenant || (asked !== undefined ? String(asked) : '');
            if (!want) {
              send(400, { error: `lookup needs the tenant: the server runs with --tenant-field ${tenantField}` });
              return;
            }
            const hits = await store.lookup(ids);
            const allowed = hits.filter(
              (h) => String((h.doc.meta as Record<string, unknown> | undefined)?.[tenantField]) === want,
            );
            send(200, { hits: allowed, count: allowed.length });
            return;
          }
          const t0 = performance.now();
          const hits = await store.lookup(ids);
          send(200, { hits, count: hits.length, timingsMs: Math.round((performance.now() - t0) * 1000) / 1000 });
          return;
        }

        if (pathname === '/count') {
          if (raw.filter) validateFilter(raw.filter, 'filter');
          const countFilter = scopedFilter(raw.filter as Record<string, unknown> | undefined, keyTenantOf(req), 'count');
          const out = await store.count({ filter: countFilter });
          send(200, out);
          return;
        }

        if (pathname === '/delete') {
          if (raw.filter) validateFilter(raw.filter, 'filter');
          const delFilter = scopedFilter(raw.filter as Record<string, unknown> | undefined, keyTenantOf(req), 'delete');
          const ids = Array.isArray(raw.ids) ? (raw.ids as string[]).map(String) : undefined;
          if (!ids && !raw.filter) {
            send(400, { error: 'body needs `ids` (array) or `filter`' });
            return;
          }
          const out = await store.delete({ ids, filter: delFilter });
          audit({ event: 'delete', key: keyTenantOf(req) ? undefined : undefined, tenant: keyTenantOf(req), deleted: out.deleted, ids: ids?.length ?? 0, requestId });
          send(200, out);
          return;
        }

        if (pathname === '/update') {
          if (raw.filter) validateFilter(raw.filter, 'filter');
          const updFilter = scopedFilter(raw.filter as Record<string, unknown> | undefined, keyTenantOf(req), 'update');
          const ids = Array.isArray(raw.ids) ? (raw.ids as string[]).map(String) : undefined;
          if (!ids && !raw.filter) {
            send(400, { error: 'body needs `ids` (array) or `filter`' });
            return;
          }
          if (raw.meta === undefined && raw.text === undefined) {
            send(400, { error: 'body needs `meta` and/or `text`' });
            return;
          }
          const out = await store.update({
            ids,
            filter: updFilter,
            meta: raw.meta as Record<string, unknown> | undefined,
            text: typeof raw.text === 'string' ? raw.text : undefined,
            replaceMeta: raw.replaceMeta === true,
          });
          audit({ event: 'update', tenant: keyTenantOf(req), updated: out.updated, requestId });
          send(200, out);
          return;
        }

        if (pathname === '/upsert') {
          const docs = raw.docs;
          const vectors = raw.vectors;
          if (!Array.isArray(docs) || docs.length === 0) {
            send(400, { error: 'body.docs must be a non-empty array' });
            return;
          }
          if (!Array.isArray(vectors) || vectors.length !== docs.length) {
            send(400, { error: 'body.vectors must be an array with one vector per doc' });
            return;
          }
          if (tenantField) {
            const keyTenant = keyTenantOf(req);
            for (let i = 0; i < docs.length; i++) {
              const doc = docs[i] as DocRecord;
              const meta = (doc.meta ?? {}) as Record<string, unknown>;
              if (keyTenant) {
                if (meta[tenantField] !== undefined && String(meta[tenantField]) !== keyTenant) {
                  send(403, {
                    error: `docs[${i}] declares ${tenantField} "${String(meta[tenantField])}" but this key is bound to "${keyTenant}"`,
                  });
                  return;
                }
                doc.meta = { ...meta, [tenantField]: keyTenant };
                continue;
              }
              if (meta[tenantField] === undefined) {
                send(400, { error: `docs[${i}] is missing meta.${tenantField}; the server requires it on every upsert` });
                return;
              }
            }
          }
          // an empty store has no dim yet: the first upsert must supply one
          const dim = store.manifest.dim || Number(raw.dim ?? 0);
          if (!dim) {
            send(400, { error: 'body.dim is required for the first upsert into an empty store' });
            return;
          }
          const flat = new Float32Array(docs.length * dim);
          for (let i = 0; i < docs.length; i++) {
            const v = vectors[i] as number[];
            if (!Array.isArray(v) || v.length !== dim) {
              send(400, { error: `vectors[${i}] must have ${dim} numbers` });
              return;
            }
            for (let d = 0; d < dim; d++) flat[i * dim + d] = v[d];
          }
          const entry = await store.upsert(docs as DocRecord[], flat, {
            dim,
            binary: raw.binary !== false,
            quantize:
              raw.quantize === false
                ? false
                : raw.quantize === 'binary' || raw.quantize === 'int8'
                  ? raw.quantize
                  : 'int8',
          });
          audit({ event: 'upsert', tenant: keyTenantOf(req), rows: entry.count, segment: entry.id, requestId });
          send(201, { segment: entry });
          return;
        }

        send(404, { error: `no route for POST ${pathname}` });
        return;
      }

      send(405, { error: `method ${method} not allowed` });
    };

    if (inflight >= maxInflight) {
      send(503, { error: 'too many concurrent queries', inflight });
      return;
    }
    inflight++;
    handle()
      .catch((err: unknown) => {
        metrics.errors++;
        const message = err instanceof Error ? err.message : String(err);
        const path = err instanceof FilterError || err instanceof SortError ? err.message.split(':')[0] : undefined;
        const status =
          err instanceof ForbiddenError
            ? 403
            : err instanceof FilterError || err instanceof SortError
            ? 400
            : /dims|needs|must|invalid|expected|unknown filter|body|finite|NaN|Infinity|all zeros/i.test(message)
              ? 400
              : 500;
        send(status, { error: message, path, requestId });
      })
      .finally(() => {
        inflight--;
      });
  });

  if (opts.backupDir) {
    const intervalMin = Math.max(1, opts.backupIntervalMin ?? 60);
    const keep = Math.max(1, opts.backupKeep ?? 7);
    const runBackup = async (why: string): Promise<void> => {
      try {
        const out = path.join(opts.backupDir as string, stamp());
        const res = await snapshotTo(opts.dir, out);
        if (res.problems.length > 0) {
          console.log(`backup (${why}): ${res.problems.length} problem(s) — ${res.problems[0]}`);
          return;
        }
        const removed = await pruneBackups(opts.backupDir as string, keep);
        console.log(
          `backup (${why}): ${res.segments} segments, ${(res.bytes / 1024 / 1024).toFixed(1)} MB -> ${out}` +
            `${res.attempts > 1 ? ` (stable on attempt ${res.attempts})` : ''}` +
            `${removed.length > 0 ? `, pruned ${removed.length}` : ''}`,
        );
      } catch (err) {
        console.log(`backup (${why}) failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    };
    void runBackup('startup');
    const timer = setInterval(() => void runBackup('schedule'), intervalMin * 60_000);
    timer.unref();
  }

  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 70_000;
  return { server, store, metrics };
}

/** Prometheus text exposition. */
export function renderMetrics(m: Metrics, store: VectorStore): string {
  const s = store.stats() as Record<string, number>;
  const lines: string[] = [];
  lines.push('# HELP ragforge_requests_total HTTP requests by route');
  lines.push('# TYPE ragforge_requests_total counter');
  for (const [route, count] of m.requests) lines.push(`ragforge_requests_total{route="${route}"} ${count}`);
  lines.push('# HELP ragforge_responses_total HTTP responses by status code');
  lines.push('# TYPE ragforge_responses_total counter');
  for (const [status, count] of m.statuses) lines.push(`ragforge_responses_total{status="${status}"} ${count}`);
  lines.push('# HELP ragforge_queries_total search queries served');
  lines.push('# TYPE ragforge_queries_total counter');
  lines.push(`ragforge_queries_total ${m.queryCount}`);
  lines.push('# HELP ragforge_query_ms_total cumulative search time');
  lines.push('# TYPE ragforge_query_ms_total counter');
  lines.push(`ragforge_query_ms_total ${Math.round(m.queryMsTotal * 1000) / 1000}`);
  lines.push('# HELP ragforge_errors_total handler errors');
  lines.push('# TYPE ragforge_errors_total counter');
  lines.push(`ragforge_errors_total ${m.errors}`);
  lines.push('# HELP ragforge_rows rows in the index');
  lines.push('# TYPE ragforge_rows gauge');
  lines.push(`ragforge_rows ${s.rows ?? 0}`);
  lines.push('# HELP ragforge_live_rows rows not marked deleted');
  lines.push('# TYPE ragforge_live_rows gauge');
  lines.push(`ragforge_live_rows ${s.liveRows ?? 0}`);
  lines.push('# HELP ragforge_segments open segment files');
  lines.push('# TYPE ragforge_segments gauge');
  lines.push(`ragforge_segments ${s.segments ?? 0}`);
  lines.push('# HELP ragforge_uptime_seconds process uptime');
  lines.push('# TYPE ragforge_uptime_seconds counter');
  lines.push(`ragforge_uptime_seconds ${((Date.now() - m.startedAt) / 1000).toFixed(1)}`);
  return `${lines.join('\n')}\n`;
}

/** The DSL description, served so a client can discover it at runtime. */
export function filterDocs(): Record<string, unknown> {
  return {
    filterVersion: FILTER_VERSION,
    filter: {
      shorthand: { '{"lang":"en"}': 'equality', '{"tags":["ai","ml"]}': 'array membership ($in)' },
      comparison: ['$eq', '$ne', '$gt', '$gte', '$lt', '$lte'],
      membership: ['$in', '$nin', '$all'],
      presence: ['$exists', '$size', '$type'],
      text: ['$regex (+$options)', '$contains', '$startsWith', '$endsWith'],
      logical: ['$and', '$or', '$nor', '$not'],
      fields: 'id, text, meta, or any meta key — dotted paths like "meta.source.url" work',
    },
    sort: {
      forms: ['"year:desc"', '["year:desc","score:asc"]', '[{"field":"year","order":"desc"}]'],
      rules: 'missing values sort last in both directions; ties break on id so pages are stable',
      limit: 8,
    },
    pagination: 'offset + k on score-ranked and sorted queries',
    projection: 'select: ["id","text","meta.lang"]',
  };
}

async function loadConfigFile(path: string): Promise<Partial<ServerOptions>> {
  const raw = await fsp.readFile(path, 'utf8');
  return JSON.parse(raw) as Partial<ServerOptions>;
}

async function main(): Promise<void> {
  const flags = parseFlags(process.argv.slice(2));
  let fileCfg: Partial<ServerOptions> = {};
  const cfgPath = flags.config ?? process.env.RAGFORGE_CONFIG;
  if (cfgPath) fileCfg = await loadConfigFile(cfgPath);

  let keys = fileCfg.keys;
  const keysJson = flags.keys ?? process.env.RAGFORGE_KEYS;
  if (keysJson) {
    try {
      keys = JSON.parse(keysJson) as Record<string, KeyConfig>;
    } catch (err) {
      console.error(`--keys is not valid JSON: ${(err as Error).message}`);
      process.exit(1);
    }
  }

  const opts: ServerOptions = {
    dir: flags.dir ?? process.env.RAGFORGE_DIR ?? fileCfg.dir ?? 'data',
    port: Number(flags.port ?? process.env.PORT ?? fileCfg.port ?? 8080),
    host: flags.host ?? process.env.RAGFORGE_HOST ?? fileCfg.host ?? '0.0.0.0',
    workers: Number(flags.workers ?? process.env.RAGFORGE_WORKERS ?? fileCfg.workers ?? 0),
    token: flags.token ?? process.env.RAGFORGE_TOKEN ?? fileCfg.token,
    keys,
    rateLimit: Number(flags['rate-limit'] ?? process.env.RAGFORGE_RATE_LIMIT ?? fileCfg.rateLimit ?? 0),
    cors: flags.cors ?? process.env.RAGFORGE_CORS ?? fileCfg.cors ?? '*',
    maxBody: Number(flags['max-body'] ?? process.env.RAGFORGE_MAX_BODY ?? fileCfg.maxBody ?? DEFAULT_MAX_BODY),
    maxInflight: Number(flags['max-inflight'] ?? process.env.RAGFORGE_MAX_INFLIGHT ?? fileCfg.maxInflight ?? DEFAULT_MAX_INFLIGHT),
    logRequests: (flags['no-log'] ?? process.env.RAGFORGE_NO_LOG) === undefined,
    tenantField: flags['tenant-field'] ?? process.env.RAGFORGE_TENANT_FIELD ?? fileCfg.tenantField,
    requireAuth: (flags['require-auth'] ?? process.env.RAGFORGE_REQUIRE_AUTH) !== undefined,
    backupDir: flags['backup-dir'] ?? process.env.RAGFORGE_BACKUP_DIR ?? fileCfg.backupDir,
    backupIntervalMin: Number(flags['backup-interval-min'] ?? process.env.RAGFORGE_BACKUP_INTERVAL_MIN ?? fileCfg.backupIntervalMin ?? 60),
    backupKeep: Number(flags['backup-keep'] ?? process.env.RAGFORGE_BACKUP_KEEP ?? fileCfg.backupKeep ?? 7),
    auditLog: flags['audit-log'] ?? process.env.RAGFORGE_AUDIT_LOG ?? fileCfg.auditLog,
  };

  const { server, store } = await createServer(opts);
  const noAuth = !(opts.keys && Object.keys(opts.keys).length > 0) && !opts.token;
  if (noAuth) {
    console.log(
      'WARNING: authentication is off — anyone who can reach this port can read and write every document. ' +
        'Set RAGFORGE_KEYS, or pass --require-auth to refuse to start without keys.',
    );
  }
  if (opts.tenantField && opts.keys) {
    for (const [key, cfg] of Object.entries(opts.keys)) {
      if (!cfg.tenant) {
        console.log(
          `WARNING: key "${cfg.name ?? key.slice(0, 8)}" has no tenant bound, so it must supply the tenant ` +
            'filter itself — a client could then ask for any tenant. Bind one with {"tenant":"acme"}.',
        );
      }
    }
  }
  server.listen(opts.port, opts.host, () => {
    const s = store.stats();
    console.log(
      `ragforge listening on http://${opts.host}:${opts.port}  ` +
        `segments=${s.segments} rows=${s.rows} dim=${s.dim} metric=${s.metric} ` +
        `workers=${s.workers} auth=${keys && Object.keys(keys).length > 0 ? 'on' : 'off'} ` +
        `tenant=${opts.tenantField ?? 'off'} backup=${opts.backupDir ?? 'off'} audit=${opts.auditLog ? 'on' : 'off'} ` +
        `loadMs=${s.loadMs}`,
    );
  });

  const shutdown = (sig: string): void => {
    console.log(`${sig} received, draining`);
    server.close(() => {
      void store.close().then(() => process.exit(0));
    });
    setTimeout(() => process.exit(0), 10_000).unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

if (require.main === module) {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
