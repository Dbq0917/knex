# SQL assembly benchmarks

These scripts measure the query-string assembly hot path (identifier quoting,
`columnize` joins and `group by` / `order by` assembly) without a database.

## Correctness

The assembly examples shipped with the repository are the acceptance oracle:

```bash
npx mocha --exit -t 10000 \
  test/unit/query/builder.js \
  test/unit/query/formatter.js \
  test/unit/query/string.js
```

The full DB-less unit suite (including every dialect's golden SQL examples and
the CLI tests) is run with `npm run test:unit-only`.

## Time and resident memory, measured separately

`sql-assembly.js` runs the repeated-query loop and the rotating-column loop and
emits one `BENCH_RESULT` JSON line. Timing and memory are separate modes/process
invocations so GC and memory probes cannot perturb the timing numbers:

```bash
# Timing (current tree)
node benchmark/sql-assembly.js --mode=time --dialect=pg

# Resident retention after rotating through 10,000 column names
node --expose-gc benchmark/sql-assembly.js --mode=memory --dialect=pg

# Compare against a pristine baseline checkout
node benchmark/sql-assembly.js --mode=time --dialect=pg \
  --knex=/path/to/knex-base/knex.js
```

## Paired acceptance gate

`acceptance.js` checks out the pinned base commit as a temporary git worktree,
loads baseline and patched knex in one process, alternates measurement rounds,
verifies SQL text and bindings are identical, and enforces the memory budget:
the bounded identifier cache may retain at most 15% of the 10,000 rotating
names (the default cap is 1024 entries, i.e. 10.24%).

```bash
npm run bench:acceptance                      # pg, 9 paired rounds
node --expose-gc benchmark/acceptance.js --dialects=pg,mysql,mssql,sqlite3,oracledb
```

The time gate targets the wide report loop where string assembly dominates
(many select / group-by / order-by columns, one builder recompiled repeatedly):
per-assembly time at or below 40% of baseline and at least 2x throughput.

## What changed

- `lib/formatter/identifier-cache.js`: per-client bounded FIFO memo of fully
  assembled identifier expressions. Bypassed whenever a user
  `config.wrapIdentifier` hook is configured.
- `lib/formatter/wrappingFormatter.js`: string fast paths in `wrap` and
  `columnize`; allocation-free `asc`/`desc` and operator lookups; a validated
  per-client `WeakMap` memo for joins of all-string column arrays (safe against
  later array mutation, and weak so rotating one-off arrays are not retained).
- Dialect `wrapIdentifierImpl` implementations use identity fast paths for
  identifiers without the special quote/bracket characters; the original regex
  escaping remains for every edge case, so output is byte-for-byte unchanged.
