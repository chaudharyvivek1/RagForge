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

## Result after the compiler fixes

| workload | TS ms | Setu ms | ratio |
|---|---:|---:|---:|
| `dot_off` (dim 128) ×20 000 | 1.6 | 8.2 | 5.03× |
| `l2_sq_off` (dim 128) ×20 000 | 1.8 | 5.0 | 2.76× |
| `mulberry32` ×2 000 | 0.012 | 0.048 | 3.98× |
| `gaussian` ×2 000 | 0.138 | 0.084 | **0.61×** |
| `pack_bits` (dim 128) ×20 000 | 4.8 | 6.2 | 1.30× |
| `hamming_off` (dim 128) ×20 000 | 0.127 | 0.164 | 1.29× |
| `quantize_int8` (dim 128) ×20 000 | 14.4 | 26.7 | 1.86× |
| `int_dot_off` (dim 128) ×20 000 | 1.4 | 7.6 | 5.39× |
| `TopK` push (k=10, 2 000 scores) ×20 | 0.100 | 0.351 | 3.53× |
| **geometric mean** | | | **2.33×** |

## Before → after

| workload | before (arithmetic helpers) | after bitwise ops | after bitwise + std.math |
|---|---:|---:|---:|
| `dot_off` | 12.30× | 5.38× | 5.03× |
| `l2_sq_off` | 10.29× | 2.81× | 2.76× |
| `mulberry32` | 35 726× | 1.06× | 3.98× |
| `gaussian` | 6 813× | 12.77× | **0.61×** |
| `pack_bits` | 4.92× | 1.32× | 1.30× |
| `hamming_off` | 2.92× | 1.29× | 1.29× |
| `quantize_int8` | 9.26× | 10.96× | 1.86× |
| `int_dot_off` | 10.52× | 5.47× | 5.39× |
| `TopK` push | 0.41× | 3.77× | 3.53× |
| **geometric mean** | **29.66×** | **3.50×** | **2.33×** |

Run-to-run noise is real (the sandbox is shared): the same script gave 8.1× and 12.3× for
`dot_off` on two runs before the fixes. The two columns after the fixes are one run each;
the trend (mulberry32, gaussian, pack_bits, hamming, quantize) is far outside the noise.

## What changed

1. **F1 fixed — bitwise operators** (`& | ^ << >> >>>` in the lexer, parser, type checker and
   JS emitter, setu-forge branch `fix/setu-port-findings`). The port's numeric prelude no
   longer emulates them with arithmetic loops: `band`, `bor`, `bxor`, `shr`, `pow2i`, `idiv`
   are gone, `imul_u` is three shifts and a mask, `popcount32` / `pack_bits` / `hamming_off`
   use the operators directly.
   `mulberry32` went from 35 726× to ~1–4×; `pack_bits` 4.92× → 1.30×; `hamming_off` → 1.29×.
2. **F2 fixed — std.math prelude** (`abs, min, max, floor, ceil, round, sqrt, ln, cos, sin`
   in the prelude, lowered to `Math.*` by the JS backend). The port's `sqrt_f`/`ln_f`/`cos_f`/
   `floor_f`/`round_f` are now thin wrappers over the builtins.
   `gaussian` went from 6 813× to 0.61× (faster than the TS original); `quantize_int8`
   10.96× → 1.86×.
   The builtin `round` is `Math.round`, which also fixes a fidelity bug: the old arithmetic
   helper rounded negative halves away from zero (`-2.5` → `-3`), the TS original gives `-2`.

## What remains

* **The 2–5× on the arithmetic loops is `list[float]` vs `Float32Array`** — the Setu port runs
  on a plain JS array (f64), the TS original on a typed array (f32). This is F11: Setu has no
  typed arrays. Fixing it is a language/representation decision, not a bug.
* `TopK` is 3.5× — same heap code, but struct field access goes through the same JS object
  property as the class; the gap is the extra `topk_*` function calls (no `impl` methods, F5).
* `dot_off` / `int_dot_off` 5× is the array difference again.

The benchmark is the quantitative case for the compiler findings in `FINDINGS.md`: the
functional port is correct (39/39 values, `setu/tools/diff.mjs`), and the two gaps that
mattered for speed — F1 and F2 — are now fixed.
