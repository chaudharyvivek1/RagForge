# Setu port — benchmark

`setu/tools/bench.mjs` times the same workloads on the Setu port (compiled by `setuc build
--target js`) and on the TypeScript original (`dist/src/math.js`). Best of 3 runs each,
Node v20.20.2, sandbox container, single thread.

```bash
npm run build                                   # the TS original: dist/src/math.js
node setu/tools/bench.mjs --setuc <path>/setu-forge/dist/src/cli.js
# or: npm run bench:setu   (uses $SETUC_CLI, then setuc on PATH, then ../setu-forge)
```

The harness builds `setu/math.setu` into `setu/.build/math.mjs` (git-ignored), appends an
export list to the emitted module, imports both modules and runs the workloads.

## Result

| workload | TS ms | Setu ms | ratio |
|---|---:|---:|---:|
| `dot_off` (dim 128) ×20 000 | 1.7 | 20.8 | 12.30× |
| `l2_sq_off` (dim 128) ×20 000 | 1.8 | 18.9 | 10.29× |
| `mulberry32` ×2 000 | 0.012 | 441.9 | 35 726× |
| `gaussian` ×2 000 | 0.126 | 858.0 | 6 813× |
| `pack_bits` (dim 128) ×20 000 | 10.4 | 51.3 | 4.92× |
| `hamming_off` (dim 128) ×20 000 | 0.151 | 0.441 | 2.92× |
| `quantize_int8` (dim 128) ×20 000 | 39.2 | 362.8 | 9.26× |
| `int_dot_off` (dim 128) ×20 000 | 1.4 | 14.8 | 10.52× |
| `TopK` push (k=10, 2 000 scores) ×20 | 0.981 | 0.403 | 0.41× |
| **geometric mean** | | | **29.66×** |

Run-to-run noise is real (the sandbox is shared): a second run of the same script gave 8.1×
for `dot_off` and 6.8× for `quantize_int8`. The two PRNG numbers are stable because they are
dominated by the arithmetic helpers.

## What the numbers mean

* **The arithmetic loop is 3–12× slower.** The TS original runs on `Float32Array`; the Setu
  port runs on `list[float]`, which the JS backend emits as a plain JS array. Both do the
  same work; the array is the difference. `TopK` is the one workload where the port wins
  (0.41×) — the heap code is identical, and the struct field access is as cheap as the class.
* **The bitwise-heavy paths are 100–30 000× slower.** This is the cost of finding F1: Setu has
  no bitwise operators, so `band`, `bor`, `bxor`, `shr`, `imul_u` are arithmetic loops
  (O(32) each) in the numeric prelude. `mulberry32` calls them three times per number;
  `gaussian` calls `ln_f` and `cos_f` (60- and 24-term series) on top.
  A compiler that emits `^`, `>>>`, `|` and `Math.imul` directly would make this row the
  same order as `dot_off`.
* **`pack_bits` / `hamming_off`** pay the same helper cost but over 128 dimensions, so the
  ratio is smaller.

The benchmark is the quantitative case for the compiler findings in `FINDINGS.md`: the
functional port is correct (39/39 values, `setu/tools/diff.mjs`), and the two gaps that
matter for speed are F1 (bitwise operators) and F2 (numeric builtins).
