/**
 * Shared types for ragforge.
 *
 * The on-disk format is deliberately plain JSON so a human can open a segment
 * file, read it, and hand-edit it. See README.md ("Segment file format").
 */

export type Metric = 'cosine' | 'dot' | 'euclidean';

/** One row of user data. `vector` lives beside this, not inside it. */
export interface DocRecord {
  id: string;
  text?: string;
  meta?: Record<string, unknown>;
}

/** One coarse cluster ("cell") inside a segment, plus the local row ids it holds. */
export interface SegmentCell {
  /** centroid vector */
  c: number[];
  /** local row offsets (0..count-1) that belong to this cell */
  ids: number[];
}

/**
 * A single segment file, `data/segments/seg-0000.json`.
 *
 * `vectors` and `docs` are parallel arrays: vectors[i] <-> docs[i].
 * When `vectorsFile` is set, the vectors live in a little-endian float32
 * sidecar (`seg-0000.vec`) and `vectors` is omitted.
 */
export interface SegmentFile {
  id: string;
  version: number;
  dim: number;
  metric: Metric;
  count: number;
  createdAt: string;
  /** true when the stored vectors are already L2-normalised (cosine) */
  normalized?: boolean;
  cells?: SegmentCell[];
  vectors?: number[][];
  vectorsFile?: string;
  /** int8 codes sidecar: 1 byte per value, same row-major layout as `vectors` */
  codesFile?: string;
  /** the float value that code 127 stands for, per segment */
  quantScale?: number;
  /** 1-bit codes sidecar: sign bits, `bitsPerRow` int32 words per row */
  bitsFile?: string;
  /** int32 words per row in `bitsFile` */
  bitsPerRow?: number;
  /** inverted payload index sidecar: value -> rows, plus doc id -> row */
  indexFile?: string;
  docs: DocRecord[];
}

/** The router table: everything needed to choose segments without opening them. */
export interface ManifestSegmentEntry {
  id: string;
  path: string;
  count: number;
  dim: number;
  metric: Metric;
  nlist: number;
  centroids: number[][];
  bytes?: number;
  createdAt?: string;
  quantized?: boolean;
  quantScale?: number;
  /** true when the segment has packed 1-bit codes */
  binary?: boolean;
  /** payload fields with an inverted index in the `.idx` sidecar */
  indexedFields?: string[];
}

export interface Manifest {
  version: number;
  dim: number;
  metric: Metric;
  updatedAt: string;
  segments: ManifestSegmentEntry[];
}

export interface SearchOptions {
  k: number;
  /** raw query vector; must be `dim` long */
  vector?: number[];
  /** optional query text, used for the lexical half of a hybrid search */
  text?: string;
  metric?: Metric;
  /** how many segment files the router may open (default: all) */
  topSegments?: number;
  /** how many cells per segment to scan (default: auto from nlist) */
  topCells?: number;
  /** ignore the router, scan every vector — use for ground truth */
  exact?: boolean;
  /** 0..1, weight of the vector score in a hybrid vector+BM25 score. Default 1 */
  hybrid?: number;
  /** 0..1, MMR lambda for diversity. 0 = off (default) */
  mmr?: number;
  filter?: Record<string, unknown>;
  minScore?: number;
  includeVectors?: boolean;
  /**
   * On quantised segments: how many merged candidates to rescore exactly in
   * float32. Default 32 for int8 segments and 512 for 1-bit segments (measured:
   * int8 recovers full recall at 32, binary needs ~512 at 128 dims). One pass
   * over the merged list, so the cost does not grow with segment count.
   * 0 disables rescoring (fastest, least accurate).
   */
  rescore?: number;
  /**
   * Skip this many ranked hits (offset pagination). Pages are guaranteed to be
   * prefixes of one big page while `offset + k <= rescore`; past that depth the
   * quantised path widens its pool and pages can differ from a single call.
   * With `quantize: 'off'` paging is exact at any depth.
   */
  offset?: number;
  /**
   * Order by stored fields instead of by score. Accepts "year:desc",
   * ["year:desc", "score:asc"] or [{field, order}]. When set, the vector score
   * stops being the ranking key and the scan collects the matching rows.
   */
  sort?: unknown;
  /** hard cap on rows collected for a sorted query (default 20000) */
  sortLimit?: number;
  /** return only these doc fields, e.g. ["id", "text", "meta.lang"] */
  select?: string[];
  /**
   * Which stored codes to scan with. 'auto' (default) uses 1-bit codes when the
   * segment has them, then int8, then float32. 'off' forces the exact float32
   * path, which is how you measure the quantisation trade-off.
   */
  quantize?: 'auto' | 'binary' | 'int8' | 'off';
}

export interface Hit {
  id: string;
  score: number;
  vectorScore?: number;
  lexicalScore?: number;
  segment: string;
  doc: DocRecord;
  vector?: number[];
}

export interface Timings {
  route: number;
  scan: number;
  merge: number;
  /** time spent rescoring candidates in float32 (0 when the exact path ran) */
  rescore: number;
  total: number;
  /** vectors actually scored (coarse pass) */
  scanned: number;
  /** candidates rescored against the float32 copy */
  rescored: number;
  /** which code path the coarse pass used */
  mode: 'float32' | 'int8' | 'binary';
  /** rows reached through the metadata index instead of a scan (0 = no index used) */
  indexed: number;
  /** segment files touched */
  segmentsTouched: number;
}

export interface SearchResponse {
  hits: Hit[];
  timings: Timings;
  k: number;
  offset: number;
  /** true when the answer was cut off by sortLimit */
  truncated?: boolean;
}

export interface CountResponse {
  count: number;
  timings: Timings;
}

export interface DeleteOptions {
  ids?: string[];
  filter?: Record<string, unknown>;
}

export interface DeleteResponse {
  deleted: number;
  segments: number;
  timingsMs: number;
}

export interface UpdateOptions {
  ids?: string[];
  filter?: Record<string, unknown>;
  /** fields to merge into doc.meta (null removes a key) */
  meta?: Record<string, unknown>;
  /** replace doc.text */
  text?: string;
  /** replace meta instead of merging (default false) */
  replaceMeta?: boolean;
}

export interface UpdateResponse {
  updated: number;
  segments: number;
  timingsMs: number;
}

/** Internal candidate, before fusion / MMR / hydration. */
export interface Cand {
  /** global doc id */
  id: string;
  /** local row index inside the segment */
  row: number;
  segment: string;
  /** vector score, higher is better */
  v: number;
  /** lexical (BM25) score, higher is better */
  l: number;
  /** candidate vector, only filled when the caller asked for it */
  vec?: Float32Array;
}
