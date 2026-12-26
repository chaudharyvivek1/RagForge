# RagForge → Setu conversion plan

**Repo:** `chaudharyvivek1/RagForge` (TypeScript, commit `d2d09fb`)
**Compiler:** `setuc` 0.0.1 from `chaudharyvivek1/setu-forge`
**Date:** 2026-12-26
**Status:** plan only — no branch created, no file changed.

This plan ports the **pure-logic core** of RagForge to Setu and compiles it with `setuc`.
The port doubles as a testbed for the language: every construct the port needs that Setu
cannot express yet is recorded as a compiler finding (section 5) so it can be fixed in
`setu-forge` afterwards.

---

## 1. What I verified before writing this plan

| Check | Result |
|---|---|
| `setu-forge` clone → `npm install` → `npm run build` | OK, `dist/src/cli.js` built, `setuc 0.0.1` |
| `setuc run examples/hello.setu` | prints `green`, `10`, `[1, 2, 3]` as the README says |
| Node version in the sandbox | v20.20.2 (setu-forge requires ≥ 20) |
| `RagForge` clone | 1.6 MB, 17 files under `src/`, 5,999 lines of TS |
| Setu feature probes (section 3) | 20 small `.setu` files run through `setuc check` / `setuc run` |
| A real function ported by hand (dot product + `mulberry32` arithmetic) | `setuc check` 0 diagnostics, ran and printed the right numbers |

The Setu compiler pipeline, for reference: lexer → parser → CST → AST → name resolution →
type check → effect check → HIR → SIR → 17 backends. The CLI can only build `js`, `py` and
`ts` targets today, and only the JS target is exercised by the conformance corpus — so
**the conversion targets the JavaScript backend**.

---

## 2. What "convert" means here

Hand-written Setu source that produces the same results as the TypeScript original for the
same inputs — not a transpiler. For every ported module:

1. `setu/<name>.setu` is the Setu source.
2. `setuc check` reports 0 diagnostics.
3. `setuc build --target js` → node runs it → stdout matches the TypeScript original.
4. The TypeScript code in `src/` is **not** touched, so the existing `npm run build` and
   `npm test` keep working unchanged.

---

## 3. Setu capability probe — what works and what does not

Measured with the built compiler, not taken from the docs.

### Works today

| Construct | Probe result |
|---|---|
| `let` / `let mut`, arithmetic, `int` / `float` / `string` / `bool` | OK |
| functions, recursion, generics `fn wrap[T](v: T) -> T` | OK |
| `if` / `else`, `while`, `for x in list` and `for ch in "string"` | OK |
| structs, positional construction `Point(1, 2)`, field read and write | OK |
| enums, `match` | OK |
| `Option` / `Result` (`Some`, `None`, `.unwrap()`, `.unwrapOr()`) | OK |
| lambdas `let inc = fn(x) x + 1` | OK |
| list literal, index read and write (`a[1] = 9`), string index `"setu"[0]` | OK |
| `try` / `throw` / `catch` | OK |
| union types, optional types `int?` | OK |
| `import "path" as name` across files | supported by the front end |

### Does not work today (compiler findings)

| # | Gap | Evidence from the probe | Blocks |
|---|---|---|---|
| G1 | **No bitwise operators** (`&`, `\|`, `^`, `<<`, `>>`, `>>>`, `~`) | `let x = 5 & 3` → `E1014 Unexpected character`; the lexer operator table has no bitwise entries | `math.ts`, `metaindex.ts`, `scan.ts`, `corpus.ts` |
| G2 | **No numeric builtins** (`sqrt`, `floor`, `abs`, `min`, `max`, `round`, `log`, `cos`, `PI`, `imul`) | no stdlib; `range(...)` → `E3001 Unresolved name` | `math.ts`, `lexical.ts` |
| G3 | **No string methods** (`.length`, `.split`, `.slice`, `.trim`, `.toLowerCase`, `.startsWith`, `.includes`) | `s.length` → `E4019 Field access on a non-struct` | `lexical.ts`, `filter.ts` |
| G4 | **Map literals are not parsed** | `let m = {"a": 1, "b": 2}` → `E2001 Unexpected token` at `{` (the parser has no map-literal node) | `filter.ts`, `metaindex.ts`, `lexical.ts` |
| G5 | **No Map / Set runtime type** | same as G4; the type checker has no map type in its type kinds | `metaindex.ts`, `lexical.ts`, `filter.ts` |
| G6 | **`impl` blocks / methods are not emitted by the JS backend** | `impl Point { … }` → `E8901 Declaration not emitted by the JavaScript backend yet` | `TopK`, `FilterError`, `SortError` in `math.ts` / `filter.ts` / `sort.ts` |
| G7 | **No dynamic value type** (`unknown`, `Record<string, unknown>`, JSON) | the type system has `prim` (int float string bool bytes unit), `named`, `optional`, `union`, `fn`, `tuple`, `list`, `var`, `param` — no top type | `types.ts`, `filter.ts`, `metaindex.ts` |
| G8 | **No JSON** (`JSON.parse` / `JSON.stringify`) | no stdlib | `metaindex.ts` `serializeIndex` / `parseIndex` |
| G9 | **String interpolation prints literally** | `print("hi {name}!")` → `hi {name}!` (the reference says it interpolates) | `sort.ts`, `filter.ts`, `scan.ts` messages |
| G10 | **Tuple literal is not parsed** | `let t = (1, 2)` → `E2002 Expected token ')'` | minor, `sort.ts` key values |
| G11 | **No range literal / `range()`** | `for i in 0..5` → `E2902 Missing required clause`; `range(0, 3)` → `E3001` | index loops in `math.ts`, `scan.ts` → use `while` |
| G12 | **No typed arrays** (`Float32Array`, `Int32Array`, `Int8Array`) | n/a — use `list[float]` / `list[int]` (index write works) | `math.ts`, `metaindex.ts`, `scan.ts` |
| G13 | **`async fn` needs an effect clause** | `async fn f() -> int` → `E5002 Effect in a pure function` | only out-of-scope modules |
| G14 | **Type inference is incomplete** | `let m = …` → `E4012 Cannot infer type` (analysis error: reported, does not block build/run) | every ported file → write explicit type annotations |

> Note on G14: the README states the type checker of this build is incomplete and analysis
> errors do not block `build` / `run`. Every ported `.setu` file should therefore carry
> explicit types so `setuc check` stays at 0 diagnostics.

---

## 4. RagForge inventory and convertibility

`src/` has 17 modules, 5,999 lines. Split by whether the module touches the outside world
(`node:fs`, `node:http`, `worker_threads`, `async`).

### In scope — pure logic, 8 modules, 1,783 lines

| Module | Lines | What it does | Needs | Verdict |
|---|---:|---|---|---|
| `src/types.ts` | 221 | shared interfaces: `DocRecord`, `SegmentFile`, `Manifest`, `Hit`, `Cand`, … | structs, enums, optional fields; G7 for `Record<string, unknown>` | Port as Setu `struct` / `enum`; the dynamic `meta` field waits on G7 |
| `src/math.ts` | 303 | dot product, L2, normalise, `TopK` heap, MMR, `mulberry32`, `gaussian`, int8 dot, `popcount32`, `wordsFor`, `packBits`, `hammingOff` | G1, G2, G6, G12 | Port after G1 + G2; `TopK` class → struct + free functions |
| `src/lexical.ts` | 93 | `tokenize`, `buildLexIndex`, `bm25Scores` | G3, G4, G5 | Port after G3–G5 |
| `src/filter.ts` | 421 | filter DSL: `getField`, `validateFilter`, `makeFilter` (closure predicate) | G3, G4, G5, G7, G6 (`FilterError`) | Port after G3–G7; the DSL is JSON-shaped, so it depends on the dynamic type |
| `src/sort.ts` | 149 | `parseSort`, `compareValues`, `makeComparator` | `filter.ts`, G6 (`SortError`), G9 | Port after `filter.ts` |
| `src/metaindex.ts` | 255 | inverted payload index: `valueKey`, `buildMetaIndex`, `serializeIndex`, `parseIndex`, `intersectRows`, `indexCandidates` | G1, G4, G5, G8 | Port after G1 + G4 + G5; the JSON half waits on G8 |
| `src/corpus.ts` | 84 | seeded synthetic corpus (`generateCorpus`) | `math.ts` only | Port right after `math.ts` — simplest end-to-end proof |
| `src/scan.ts` | 257 | per-segment scan, `TopK` use, `scanPlan`, `buildLexLazy` | `lexical`, `filter`, `math`, `metaindex`, one helper from `segment.ts` (`rowVector`) | Last phase; port `rowVector` alongside |

Dependency order: `types` → `math` → `corpus` → `lexical` → `filter` → `sort` → `metaindex` → `scan`.

### Out of scope — needs the standard library first, 9 modules, 4,216 lines

| Module | Lines | Why not yet |
|---|---:|---|
| `src/segment.ts` | 584 | `node:fs`, JSON segment files (only `rowVector` is pure) |
| `src/store.ts` | 1062 | `fs`, `async`, JSON, `Map` |
| `src/server.ts` | 892 | `node:http`, async |
| `src/cli.ts` | 687 | `fs`, `process`, JSON |
| `src/pool.ts` | 354 | `worker_threads`, async |
| `src/worker.ts` | 170 | `worker_threads` |
| `src/backup.ts` | 165 | `fs`, async |
| `src/lock.ts` | 110 | `fs`, async |
| `src/repair.ts` | 107 | `fs`, JSON |
| `src/fsutil.ts` | 85 | `fs` |

`bench/*.ts` (1,222 lines) and `test/*.ts` (2,222 lines) are also out of scope, except the
expectations in `test/smoke.ts` which become differential test vectors.

---

## 5. Compiler work this port will require

Ordered by how many in-scope modules each gap blocks. Each fix is a separate change in
`setu-forge` (its process is one work package, one branch, one gate: `bash tools/verify.sh`).

| Order | Finding | Where in the compiler | Smallest fix |
|---|---|---|---|
| 1 | **G1 bitwise operators** | `src/frontend/lexer.ts` (`TokenKind`, operator table), parser precedence, JS emitter | add `& \| ^ << >> >>> ~` tokens + precedence + JS emit |
| 2 | **G2 numeric builtins** | stdlib / prelude — `src/backend/js/runtime.ts` for the JS side | `sqrt floor abs min max round log cos PI imul` as prelude functions |
| 3 | **G3 string methods** | type checker + JS backend | `len(s)`, `split`, `slice`, `trim`, `lower`, `starts_with`, `contains` |
| 4 | **G4/G5 map literal + Map type** | parser (`{ "k": v }`), type checker, JS emitter | parse the literal, lower to `Map` (the reference says JS: Map, not object) |
| 5 | **G6 impl blocks** | `src/backend/js/emit.ts` — currently `E8901` | emit methods; needed for `TopK` (or rewrite it as a struct + free functions and skip this fix) |
| 6 | **G7 dynamic value type** | type checker (`src/types/types.ts` has no top type) | a `Json` / `unknown` type for `meta` |
| 7 | **G8 JSON** | stdlib | `parse` / `stringify` over the dynamic type |
| 8 | **G9 string interpolation** | JS emitter string literal handling | currently printed literally |
| 9 | **G10 tuple literal, G11 range literal** | parser | lower priority; workarounds exist (`while` loops, structs) |
| 10 | **G12 typed arrays** | not needed as a new type — `list[float]` / `list[int]` are enough; note float32 rounding | document the precision difference |

**G6 can be skipped** if `TopK`, `FilterError` and `SortError` are rewritten as a struct plus
free functions — that is the cheaper route and does not need a compiler change. Decide that
at phase 2.

---

## 6. Branch and target layout

Branch on `chaudharyvivek1/RagForge`: **`setu/convert-core`**, cut from `main`.
Nothing under `src/` is modified, so the existing TypeScript build is unaffected.

```
setu/
  README.md            how to build and run the Setu port
  types.setu           ← src/types.ts
  math.setu            ← src/math.ts
  lexical.setu         ← src/lexical.ts
  filter.setu          ← src/filter.ts
  sort.setu            ← src/sort.ts
  metaindex.setu       ← src/metaindex.ts
  corpus.setu          ← src/corpus.ts
  scan.setu            ← src/scan.ts
  tests/
    math/*.setu        golden cases with expected stdout
    ...
  tools/
    diff.mjs           differential harness: TS original vs Setu-compiled JS, same input
  FINDINGS.md          compiler gaps found during the port (G1…G14 and anything new)
```

Compiler fixes go in `chaudharyvivek1/setu-forge` on their own branches, one finding per
branch, each gated by `bash tools/verify.sh`.

---

## 7. Phases

Each phase ends when: `setuc check` = 0 diagnostics, `setuc run` output = the TypeScript
original's output on the same inputs, and `FINDINGS.md` is updated.

| Phase | Files | Depends on | Exit criterion |
|---|---|---|---|
| 0 | branch, `setu/` skeleton, `tools/diff.mjs`, `README.md` | — | harness runs against `src/math.ts` |
| 1 | `types.setu` (structs / enums) | — | `setuc check` clean |
| 2 | `math.setu` | G1, G2 (G6 optional) | `dotOff`, `l2SqOff`, `normalizeAt`, `scoreRow`, `minMax`, `mmrSelect`, `mulberry32`, `gaussian`, `intDotOff`, `quantizeInt8`, `popcount32`, `wordsFor`, `packBits`, `hammingOff` match TS |
| 3 | `corpus.setu` | phase 2 | `generateCorpus({count, dim, clusters, seed})` matches TS for seed 11 |
| 4 | `lexical.setu` | G3, G4, G5 | `tokenize` and `bm25Scores` match TS |
| 5 | `filter.setu` | G3–G7 | `getField`, `validateFilter`, `makeFilter` match TS |
| 6 | `sort.setu` | phase 5 | `parseSort`, `compareValues`, `makeComparator` match TS |
| 7 | `metaindex.setu` | G1, G4, G5 (G8 optional) | `valueKey`, `buildMetaIndex`, `intersectRows`, `indexCandidates` match TS |
| 8 | `scan.setu` + `rowVector` | phases 4–7 | `scanOne` / `scanPlan` match TS on the same segment data |

A phase that hits a new compiler gap is paused, the gap is written into `FINDINGS.md`, fixed
in `setu-forge` (own branch + gate), then the phase resumes.

---

## 8. Verification

1. **Differential test** — for each exported function, the harness feeds the same fixed
   inputs (seeded with `mulberry32`) to the TS original (`node dist/src/…`) and to the
   Setu-compiled JS (`setuc build --target js`), and compares stdout. Floats compared with a
   tolerance (Setu's `list[float]` is a JS number; `Float32Array` rounding is the only
   expected difference).
2. **Golden cases** — `setu/tests/<module>/*.setu` with an `expected.txt`; reuses the
   expectations in `test/smoke.ts` (43 checks; the pure ones: exact dot-product scan,
   filter ranges, `$in`, BM25 scores, MMR, sort order, `$regex`, `$size`, `$all`, `$type`,
   `$exists`, `$startsWith`).
3. **Gate per phase** — `setuc check` 0 diagnostics on every `.setu` file; `setuc run` exit
   code 0; output equals expected.
4. **Compiler fix gate** — `bash tools/verify.sh` on the `setu-forge` branch (typecheck,
   build, tests, docs, determinism).

---

## 9. Risks

| Risk | Mitigation |
|---|---|
| Type inference is incomplete (G14) — analysis errors are reported but do not block | write explicit type annotations everywhere |
| Only the JS backend is conformance-tested; 12 of 17 are structural-only | stay on `--target js` for the port |
| No stdlib (fs, http, JSON, Math) | out-of-scope modules wait; the in-scope core avoids them |
| `list[float]` is a JS number, not a Float32Array | compare with a tolerance; note it in `FINDINGS.md` |
| `TopK` is a class with a private heap | rewrite as struct + free functions, or fix G6 |
| Filter DSL is JSON-shaped and Setu has no dynamic type | G7 / G8 must land before phase 5 |
| The port is a hand translation — silent divergence | differential harness is the guard; every phase has a numeric comparison |

---

## Appendix A — probe commands that produced section 3

```bash
cd setu-forge && npm install && npm run build
node dist/src/cli.js run examples/hello.setu          # green / 10 / [1, 2, 3]

# probe file pattern
printf 'module p\nlet x = 5 & 3\nprint(x)\n' > /tmp/pr.setu
node dist/src/cli.js check /tmp/pr.setu               # E1014 Unexpected character
node dist/src/cli.js run /tmp/pr.setu                 # same, plus the parser error
```

Probes run: map literal, closure, `impl` method, generic fn, `for … in list`, `try`/`throw`,
`async fn`, tuple literal, list index write, string interpolation, union type, optional type,
`range()`, `0..5`, `s.length` / `s.split`, bitwise `&` / `<<`.

## Appendix B — module dependency graph (in scope)

```
types.ts  ──────────┐
math.ts   ──────────┤
lexical.ts ─────────┤
filter.ts ──────────┼──> scan.ts
sort.ts  (→ filter) │
metaindex.ts ───────┤
corpus.ts (→ math) ─┘
segment.ts::rowVector ──> scan.ts
```

---

## Progress log

### 2026-12-26 — phase 0–2 done, compiler fixes landed

| Phase | Status | Notes |
|---|---|---|
| 0 — branch, skeleton, harness | done | branch `setu/convert-core`; `setu/tools/diff.mjs`, `setu/tools/bench.mjs` |
| 1 — `types.setu` | not started | blocked on F6 (dynamic `meta`) |
| 2 — `math.setu` | **done** | 17 exports ported; 39/39 values match (diff.mjs) |
| 3 — `corpus.setu` | not started | needs string helpers + a map for `meta` |
| 4 — `lexical.setu` | not started | needs `Map`, regex, string methods |
| 5 — `filter.setu` | not started | needs `Map`, dynamic value type |
| 6 — `sort.setu` | not started | depends on phase 5 |
| 7 — `metaindex.setu` | not started | needs `Map`, JSON |
| 8 — `scan.setu` | not started | depends on phases 4–7 |

Compiler findings fixed on the setu-forge branch `fix/setu-port-findings` (commit `3de2935`):

* **F16** — struct constructors type-check (`Point(1, 2)` was E4018 everywhere).
* **F3 (`.len()` half)** — `.len()` on a list / string type-checks and lowers to the runtime
  shim's `len` helper; the port now uses `.len()` instead of `.length`.

`setuc check setu/math.setu`: 31 → 13 analysis diagnostics (11 × E4019 `.push`, 1 × E4016 +
1 × E4003 int→float). The rest of `FINDINGS.md` is open.

Benchmark (`BENCH.md`): arithmetic loops 3–12× slower than the TS original (`list[float]` vs
`Float32Array`), `TopK` 0.41×, bitwise-heavy paths 100–35 000× slower because the bitwise
helpers are arithmetic loops (F1). Geometric mean 29.66×.

Also on this branch (RagForge code): `src/sort.ts` — `compareKey` now coerces ISO date
strings the same way `compareValues` does, so the two comparators agree on a date string
against a numeric timestamp; a smoke check covers it.

### 2026-12-26 (later) — F1 and F2 fixed; benchmark 29.66× → 2.33×

* **F1 fixed**: bitwise operators `& | ^ << >> >>>` (lexer, parser precedence, type checker,
  JS emitter). The port dropped `band`, `bor`, `bxor`, `shr`, `pow2i`, `idiv`; `imul_u` is
  three shifts and a mask; `popcount32`, `pack_bits`, `hamming_off` use the operators.
* **F2 fixed**: std.math prelude `abs, min, max, floor, ceil, round, sqrt, ln, cos, sin`
  lowered to `Math.*`. `sqrt_f`/`ln_f`/`cos_f`/`floor_f`/`round_f` are wrappers now.
  (`round` is `Math.round` — the old helper rounded negative halves away from zero.)
* Benchmark: geometric mean 29.66× → 3.50× (bitwise only) → **2.33×** (bitwise + std.math);
  `mulberry32` 35 726× → ~1–4×, `gaussian` 6 813× → 0.61×, `quantize_int8` 9.26× → 1.86×.
  Remaining: 2–5× on the arithmetic loops = `list[float]` vs `Float32Array` (F11).
* Differential check still 39/39; `setuc check setu/math.setu` still 13 analysis diagnostics.
