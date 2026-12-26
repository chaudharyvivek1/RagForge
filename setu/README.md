# Setu port

Hand-written **Setu** source for RagForge's pure-logic core, compiled with **setuc**
(the Setu compiler, `chaudharyvivek1/setu-forge`). The TypeScript under `src/` is untouched
and stays the reference: every ported function must print the same numbers as its TS twin.

Branch: `setu/convert-core`. Nothing in `src/` changes, so `npm run build` / `npm test` keep
working exactly as before.

## What is here

| File | What it is |
|---|---|
| `math.setu` | the Setu port of `src/math.ts` (303 lines, 17 exports) — the whole module |
| `tools/diff.mjs` | differential check: the same inputs through the TS original and the Setu port, compared |
| `tools/bench.mjs` | benchmark: the same workloads on both, ms and ratio |
| `FINDINGS.md` | the 19 compiler findings the port hit, each with its diagnostic code and its status |
| `BENCH.md` | the benchmark result table and what it means |
| `PLAN.md` | the full conversion plan (scope, phases, compiler work, verification) |

## Status

| File | Ported from | Status |
|---|---|---|
| `math.setu` | `src/math.ts` (303 lines, 17 exports) | **done** — 39/39 values match the TS original |
| `types.setu` | `src/types.ts` | not yet |
| `corpus.setu` | `src/corpus.ts` | not yet (needs string helpers + a map for `meta`) |
| `lexical.setu` | `src/lexical.ts` | not yet (needs `Map`, regex, string methods) |
| `filter.setu` | `src/filter.ts` | not yet (needs `Map`, a dynamic value type) |
| `sort.setu` | `src/sort.ts` | not yet (depends on `filter.ts`) |
| `metaindex.setu` | `src/metaindex.ts` | not yet (needs `Map`, JSON) |
| `scan.setu` | `src/scan.ts` | not yet (depends on the four above) |

The compiler gaps the port hit are recorded in [`FINDINGS.md`](FINDINGS.md) — 19 findings,
each with the diagnostic code that proves it.

### Compiler fixes that came out of the port

On the setu-forge branch `fix/setu-port-findings` (commit `3de2935`):

* **F16 — struct constructors type-check.** `Point(1, 2)` was `E4018 Cannot call a
  non-function` everywhere; the type checker now types a struct name in callee position as the
  constructor (fields in declaration order → E4005 / E4004 on a mismatch).
* **F3 — `.len()` on a list or a string.** Was `E4019` in the checker and a `TypeError` at run
  time. Now `fn() -> int` in the checker and lowered to the runtime shim's `len` helper by the
  JS backend. The port uses `.len()` (11 sites).

`setuc check setu/math.setu` went from 31 analysis diagnostics to 13 (11 × E4019 for `.push`,
1 × E4016 + 1 × E4003 for the one int→float division in `mulberry32`). Analysis diagnostics do
not block `build` / `run`.

## Build and run

You need a built setu-forge checkout (Node ≥ 20), with the `fix/setu-port-findings` branch
checked out for the `.len()` / struct-constructor fixes:

```bash
# once, in your setu-forge checkout
npm install && npm run build

# check the port (diagnostics go to stderr)
node dist/src/cli.js check <path>/RagForge/setu/math.setu

# run it: prints the demo vectors
node dist/src/cli.js run <path>/RagForge/setu/math.setu
```

## Differential check

`setu/tools/diff.mjs` runs the same inputs through `src/math.ts` (compiled to `dist/`) and
through `setu/math.setu` (via `setuc run`), and compares the printed values:

```bash
npm run build                                   # build dist/src/math.js (the TS original)
node setu/tools/diff.mjs --setuc <path>/setu-forge/dist/src/cli.js
# ok — 39 values match src/math.ts
```

Without `--setuc` it uses `$SETUC_CLI`, then `setuc` on PATH, then a sibling checkout
`../setu-forge/dist/src/cli.js`.

## Benchmark

```bash
npm run bench:setu                              # or: node setu/tools/bench.mjs --setuc <cli.js>
```

Best of 3 runs, Node v20.20.2 — the full table is in [`BENCH.md`](BENCH.md). Summary: the
arithmetic loops are 3–12× slower than the TS original (`list[float]` is a JS array,
`Float32Array` is not), the `TopK` heap is 0.41× (faster), and the bitwise-heavy paths are
100–35 000× slower because the bitwise helpers are arithmetic loops (F1). The geometric mean
ratio is 29.66×. That is the quantitative case for fixing F1 and F2.

## How the port is written

* Function names are the TS names in `snake_case` (`dotOff` → `dot_off`, `mmrSelect` →
  `mmr_select`). Algorithms and loop unrolling are the same.
* `Float32Array` → `list[float]` (f64 numbers), `Int8Array`/`Int32Array` → `list[int]`.
  Values that the TS stores as f32 (e.g. `normalizeVec`) differ in the last digits; the
  harness compares with a 1e-6 relative tolerance.
* The TS `TopK` class becomes `struct TopK` + `topk_new` / `topk_push` / `topk_size` /
  `topk_worst` / `topk_results` — Setu's JS backend does not emit `impl` methods (E8901).
* Setu has no standard library yet, so the numeric helpers the original takes from `Math.*`
  and the JS bitwise operators live in the "numeric prelude" at the top of `math.setu`
  (`sqrt_f`, `floor_f`, `round_f`, `abs_f`, `ln_f`, `cos_f`, `band`, `bor`, `bxor`, `shr`,
  `imul_u`, `pow2i`, `idiv`). They are ordinary Setu functions, not compiler builtins.
* The demo block at the bottom of `math.setu` prints the deterministic vectors the
  differential harness compares. It is the port's test.

## Plan

The full conversion plan (scope, phases, compiler work, verification) is `PLAN.md`.
