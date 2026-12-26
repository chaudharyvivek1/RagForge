# Setu port

Hand-written **Setu** source for RagForge's pure-logic core, compiled with **setuc**
(the Setu compiler, `chaudharyvivek1/setu-forge`). The TypeScript under `src/` is untouched
and stays the reference: every ported function must print the same numbers as its TS twin.

Branch: `setu/convert-core`. Nothing in `src/` changes, so `npm run build` / `npm test` keep
working exactly as before.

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

## Build and run

You need a built setu-forge checkout (Node ≥ 20):

```bash
# once, in your setu-forge checkout
npm install && npm run build

# check the port (diagnostics go to stderr)
node dist/src/cli.js check <path>/RagForge/setu/math.setu

# run it: prints the demo vectors
node dist/src/cli.js run <path>/RagForge/setu/math.setu
```

`setuc check` reports 31 analysis diagnostics for `math.setu` (E4019 `.length`/`.push`,
E4018 struct constructors, E4016/E4003 one int→float division). They are analysis-only —
the compiler still emits and runs the program. See `FINDINGS.md`.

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

The full conversion plan (scope, phases, compiler work, verification) is
`RagForge-Setu-Conversion-Plan.md`, delivered alongside this branch.
