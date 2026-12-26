# Setu port — compiler findings

Findings from porting `src/math.ts` to `setu/math.setu` with **setuc 0.0.1** (setu-forge, main).
Each finding is a construct the port needed that Setu cannot express (or cannot type-check)
today. Reproduce with the probe line shown.

| Id | Finding | Evidence | Workaround used in the port |
|---|---|---|---|
| F1 | No bitwise operators (`&`, `\|`, `^`, `<<`, `>>`, `>>>`) | `let x = 5 & 3` → `E1014 Unexpected character`; the lexer operator table has none | `band`, `bor`, `bxor`, `shr`, `pow2i`, `imul_u` — arithmetic loops |
| F2 | No numeric builtins (`Math.sqrt`, `floor`, `round`, `abs`, `log`, `cos`, `PI`, `imul`) | `range(0,3)` → `E3001 Unresolved name`; no stdlib | `sqrt_f` (Newton), `floor_f`, `round_f`, `abs_f`, `ln_f`, `cos_f`, `imul_u` |
| F3 | `.length` and `.push` are not in the type checker | `xs.length` / `xs.push(1)` → `E4019 Field access on a non-struct` (22 occurrences in math.setu) | used anyway — the JS target runs them; the diagnostic is analysis-only |
| F4 | Map literals / Map type | `let m = {"a": 1}` → `E2001 Unexpected token` at `{` | not needed by math.ts |
| F5 | `impl` methods are not emitted by the JS backend | `impl Point { … }` → `E8901 Declaration not emitted by the JavaScript backend yet` | `TopK` class → `struct TopK` + `topk_*` free functions |
| F6 | No dynamic value type (`unknown`, `Record<string, unknown>`) | the type system has prim / named / optional / union / fn / tuple / list / var / param only | not needed by math.ts |
| F7 | No JSON | no stdlib | not needed by math.ts |
| F8 | String interpolation prints literally | `print("hi {name}!")` → `hi {name}!` | not needed by math.ts |
| F9 | Tuple literal not parsed | `let t = (1, 2)` → `E2002 Expected token ')'` | not needed by math.ts |
| F10 | No range literal / `range()` | `for i in 0..5` → `E2902`; `range(0,3)` → `E3001` | `while` loops |
| F11 | No typed arrays (`Float32Array`, `Int32Array`, `Int8Array`) | — | `list[float]` / `list[int]`; values are f64, not f32 (see README, precision note) |
| F12 | `async fn` needs an effect clause | `async fn f() -> int` → `E5002 Effect in a pure function` | not needed by math.ts |
| F13 | Type inference incomplete | `let m = {…}` → `E4012 Cannot infer type` | explicit type annotations everywhere |
| F14 | Cross-file `import` is not emitted by the JS backend | `import "lib/numeric" as numeric` → `E8906 Import not mapped by the JavaScript backend` | one single-file module, helpers inline |
| F15 | No int↔float conversion | `bxor(t, shr(t,14)) / 4294967296.0` → `E4016 Operator not defined for these types`; `let b: float = a` → `E4001` | kept int division in int helpers; the one int→float division in `mulberry32` stays a diagnostic (runtime is fine) |
| F16 | Struct constructors are not recognised by the type checker | `TopK(kk, sc, ids, 0)` → `E4018 Cannot call a non-function` (7 occurrences) | used anyway — the JS backend emits `TopK(...)` correctly and the program runs |
| F17 | A statement ends at the newline: an expression cannot continue on the next line | `s =\n  s + …` → `E2902 Missing required clause` | the unrolled sums are written on one line |
| F18 | No integer division operator (`a / b` is float) | `7 / 2` → `3.5` | `idiv` — restoring long division on ints |
| F19 | `let` without `mut` → `E4026 Cannot mutate an immutable binding` at runtime | `let ri = 0; ri += 1` → TypeError: Assignment to constant variable | `let mut` on every counter |

## Diagnostics still reported for setu/math.setu

`setuc check setu/math.setu` reports **31 analysis diagnostics** (the build is not blocked —
analysis errors are reported and counted, they do not stop `build` / `run`):

| Code | Count | Cause |
|---|---:|---|
| E4019 | 22 | `.length` / `.push` on lists (F3) |
| E4018 | 7 | struct constructor call (F16) |
| E4016 | 1 | int / float mixed division in `mulberry32` (F15) |
| E4003 | 1 | the lambda return type that follows from the E4016 (F15) |

Everything else — the other ~330 lines of the port — type-checks clean.
