# Contributing

Thanks for looking. This is a small, dependency-free TypeScript engine, so the bar
is "does it stay correct and fast", not "does it match a style guide".

## Setup

```bash
npm install          # typescript + @types/node, nothing at runtime
npm run build
npm test             # 42 feature checks
npm run test:prod    # 48 adversarial checks (fuzz, races, crash, soak, backup)
```

Both suites must pass before a pull request. If you change behaviour that a test
covers, change the test in the same commit and say why in the message.

## The rules that are not negotiable

`docs/IMPLEMENTATION.md` lists ten invariants. The ones most often broken:

1. `rows − liveRows == deletedRows`, in both execution modes.
2. A rescored candidate set is never mixed with un-rescored scores.
3. `rescore >= k + offset`, so an answer is never short.
4. Sort order is total: missing values last, ties broken by `id`.
5. A malformed filter is an error, never a pass-through — silently ignoring one
   returns unfiltered rows, which is a data leak.
6. Every write is atomic **and durable** (`fsync` → `rename` → `fsync(dir)`).
7. Worker mode returns byte-identical id lists to single-process mode.

## Where to touch what

| you want to add | files | test to extend |
|---|---|---|
| a filter operator | `src/filter.ts` (OPS, validate, compile) | `refMatch` in `test/production.ts` — the differential test is what stops an operator from disagreeing with its docs |
| a metric | `src/math.ts`, `src/scan.ts`, `src/segment.ts` | brute-force comparison in `test/smoke.ts` |
| a code type (quantisation) | `src/segment.ts`, `src/scan.ts`, `src/store.ts` | a "codes without a float32 copy" case |
| an endpoint | `src/server.ts` (route, `/help`, auth write-list) | the "no malformed body can produce a 500" list |
| a storage backend | implement `loadSegment` for your format; keep `data`/`codes`/`bits`/`cells`/`docs` populated | both suites |

## Benchmarks

Numbers in the docs come from `bench/`. If you claim a speedup, add the row:

```bash
node dist/bench/matrix.js --phase sweep --rows 200000 --dim 128 --shape clustered
node dist/bench/matrix.js --report          # regenerates docs/BENCHMARKS.md
```

A latency without its recall is meaningless — `bench/matrix.ts` always computes
ground truth first.

## Commits

Conventional-ish prefixes, one concern per commit, imperative mood:

```
feat(filter): $startsWith on array fields
fix(scan): intersect index rows with cells by membership, not merge
docs(tuning): correct the int8 memory claim
test(prod): cover restore over a non-empty directory
```

## License

MIT (see `LICENSE`). By contributing you agree your work is licensed under the
same terms.
