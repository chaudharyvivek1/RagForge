# Setu port — compiler findings

Findings from porting `src/math.ts` to `setu/math.setu` with **setuc 0.0.1** (setu-forge, main).
Each finding is a construct the port needed that Setu could not express (or could not
type-check) on `main`. Reproduce with the probe line shown.

## Status after the compiler fixes

Four of these were fixed on the setu-forge branch `fix/setu-port-findings`
(commits `3de2935` and the follow-up `feat(compiler): bitwise operators + std.math prelude`):

| Id | What changed | Where |
|---|---|---|
| **F1** | **Bitwise operators** `& \| ^ << >> >>>` are lexed, parsed (C precedence: shift > relational > equality > `&` > `^` > `\|`), typed (`int` operands → `int`) and emitted as the JS operators | `src/frontend/token.ts`, `src/frontend/lexer.ts` (`THREE_CHAR_OPERATORS` for `>>>`), `src/frontend/parser.ts` (`BINARY_LEVELS`), `src/typecheck/check.ts` (`BITWISE_OPS`), `src/backend/js/emit.ts` (`BINARY_OPS`, `PREC.shift/bit_and/bit_xor/bit_or`) |
| **F2** | **std.math prelude**: `abs, min, max, floor, ceil, round, sqrt, ln, cos, sin` are prelude functions typed `float -> float` (min/max two args) and lowered to `Math.*` (`ln` → `Math.log`) | `src/frontend/name-resolution.ts` (`PRELUDE_ITEMS`), `src/typecheck/env.ts` (`builtinFns`), `src/backend/js/emit.ts` (`MATH_BUILTINS`) |
| **F3** (`.len()` half) | `.len()` on a `list` / `string` now type-checks (`fn() -> int`) and the JS backend lowers it to the runtime shim's new `len` helper (reads `.length`; still calls a struct's own `len` method if it has one) | `src/typecheck/check.ts` (`memberType`), `src/backend/js/emit.ts` (`call`), `src/backend/js/runtime.ts` (`len`) |
| **F16** | A struct name in callee position (`Point(1, 2)`) is now typed as the struct's constructor: fields in declaration order are the parameters (E4005 count, E4004 type) instead of E4018 "cannot call a non-function" | `src/typecheck/check.ts` (`callType` → `structCtorType`) |

Effect on the port: `band`, `bor`, `bxor`, `shr`, `pow2i`, `idiv` are gone from `math.setu`,
`imul_u` is three shifts and a mask, `sqrt_f`/`ln_f`/`cos_f`/`floor_f`/`round_f` are thin
wrappers over the builtins, and the benchmark geometric mean went from 29.66× to 2.33×
(`BENCH.md`). The builtin `round` is `Math.round`, which also fixed a fidelity bug: the old
arithmetic helper rounded negative halves away from zero (`-2.5` → `-3`), the TS original
gives `-2`.

After those fixes `setuc check setu/math.setu` reports **13 analysis diagnostics** (was 31):
11 × E4019 (`.push` — still not known to the checker), 1 × E4016 + 1 × E4003 (the one
int→float division in `mulberry32`). The differential check still passes 39/39.

The rest of the table is still open on `main`. Every one of them is a language/compiler gap,
not a bug in RagForge.

## The table

| Id | Finding | Evidence | Workaround used in the port | Status |
|---|---|---|---|---|
| F1 | No bitwise operators (`&`, `\|`, `^`, `<<`, `>>`, `>>>`) | `let x = 5 & 3` → `E1014 Unexpected character`; the lexer operator table has none | native operators now — `band`, `bor`, `bxor`, `shr`, `pow2i`, `idiv` deleted from the port | **fixed** |
| F2 | No numeric builtins (`Math.sqrt`, `floor`, `round`, `abs`, `log`, `cos`, `PI`, `imul`) | `range(0,3)` → `E3001 Unresolved name`; no stdlib | std.math prelude: `abs min max floor ceil round sqrt ln cos sin` → `Math.*` | **fixed** |
| F3 | `.length` and `.push` not in the type checker | `xs.length` / `xs.push(1)` → `E4019 Field access on a non-struct` | `.len()` for length (fixed, see above); `.push` still E4019 — runtime is fine, analysis-only | **`.len()` fixed**; `.push` open |
| F4 | Map literals / Map type | `let m = {"a": 1}` → `E2001 Unexpected token` at `{` | not needed by math.ts | open |
| F5 | `impl` methods are not emitted by the JS backend | `impl Point { … }` → `E8901 Declaration not emitted by the JavaScript backend yet` | `TopK` class → `struct TopK` + `topk_*` free functions | open |
| F6 | No dynamic value type (`unknown`, `Record<string, unknown>`) | the type system has prim / named / optional / union / fn / tuple / list / var / param only | not needed by math.ts | open |
| F7 | No JSON | no stdlib | not needed by math.ts | open |
| F8 | String interpolation prints literally | `print("hi {name}!")` → `hi {name}!` | not needed by math.ts | open |
| F9 | Tuple literal not parsed | `let t = (1, 2)` → `E2002 Expected token ')'` | not needed by math.ts | open |
| F10 | No range literal / `range()` | `for i in 0..5` → `E2902`; `range(0,3)` → `E3001` | `while` loops | open |
| F11 | No typed arrays (`Float32Array`, `Int32Array`, `Int8Array`) | — | `list[float]` / `list[int]`; values are f64, not f32 (see README, precision note) | open (design) |
| F12 | `async fn` needs an effect clause | `async fn f() -> int` → `E5002 Effect in a pure function` | not needed by math.ts | open |
| F13 | Type inference incomplete | `let m = {…}` → `E4012 Cannot infer type` | explicit type annotations everywhere | open |
| F14 | Cross-file `import` is not emitted by the JS backend | `import "lib/numeric" as numeric` → `E8906 Import not mapped by the JavaScript backend` | one single-file module, helpers inline | open |
| F15 | No int↔float conversion | `bxor(t, shr(t,14)) / 4294967296.0` → `E4016 Operator not defined for these types`; `let b: float = a` → `E4001` | kept int division in int helpers; the one int→float division in `mulberry32` stays a diagnostic (runtime is fine) | open |
| F16 | Struct constructors are not recognised by the type checker | `TopK(kk, sc, ids, 0)` → `E4018 Cannot call a non-function` | used anyway — the JS backend emits `TopK(...)` correctly and the program runs | **fixed** (`3de2935`) |
| F17 | A statement ends at the newline: an expression cannot continue on the next line | `s =\n  s + …` → `E2902 Missing required clause` | the unrolled sums are written on one line | open (by design: GRAM-001) |
| F18 | No integer division operator (`a / b` is float) | `7 / 2` → `3.5` | `idiv` — restoring long division on ints | open (by design) |
| F19 | `let` without `mut` → `E4026 Cannot mutate an immutable binding` at runtime | `let ri = 0; ri += 1` → TypeError: Assignment to constant variable | `let mut` on every counter | open (by design) |

## Diagnostics still reported for setu/math.setu

`setuc check setu/math.setu` on the fixed compiler reports **13 analysis diagnostics** (the
build is not blocked — analysis errors are reported and counted, they do not stop `build` /
`run`):

| Code | Count | Cause |
|---|---:|---|
| E4019 | 11 | `.push(...)` on a list (F3, still open) |
| E4016 | 1 | int / float mixed division in `mulberry32` (F15) |
| E4003 | 1 | the lambda return type that follows from the E4016 (F15) |

Before the fixes it was 31: 22 × E4019 (11 `.length`, 11 `.push`), 7 × E4018 (struct
constructors), 1 × E4016, 1 × E4003.
