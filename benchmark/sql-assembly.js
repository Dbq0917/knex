/**
 * SQL assembly benchmark for the report-service hot path.
 *
 * Two loops are measured separately:
 *   1. "repeat"  - the same report query assembled over and over again,
 *                  both with a fresh builder per iteration and by
 *                  recompiling one reused builder.
 *   2. "rotate"  - a loop that rotates through `--names` distinct column
 *                  names (default 10000), embedding each name in the
 *                  select list, group by and order by clauses.
 *
 * Timing and resident memory are intentionally measured in separate
 * process invocations (`--mode=time` vs `--mode=memory`) so that GC and
 * memory probes cannot perturb the timing numbers.
 *
 * Usage:
 *   node benchmark/sql-assembly.js --mode=time  --dialect=pg
 *   node --expose-gc benchmark/sql-assembly.js --mode=memory --dialect=pg
 *   node benchmark/sql-assembly.js --mode=both --knex=/tmp/knex-base/knex.js
 */

'use strict';

const path = require('path');
const { performance } = require('perf_hooks');

function parseArgs(argv) {
  const args = {
    mode: 'both',
    dialect: 'pg',
    knexPath: path.resolve(__dirname, '..', 'knex.js'),
    iters: 20000,
    names: 10000,
    rounds: 7,
    warmup: 2000,
    pattern: 'all',
  };

  for (const arg of argv.slice(2)) {
    const match = /^--([a-zA-Z-]+)=(.*)$/.exec(arg);
    if (!match) continue;
    const key = match[1].replace(/-([a-z])/g, (_m, c) => c.toUpperCase());
    let value = match[2];
    if (/^\d+$/.test(value)) value = Number(value);
    if (key === 'knex') {
      args.knexPath = path.resolve(value);
    } else {
      args[key] = value;
    }
  }
  return args;
}

const args = parseArgs(process.argv);
const knex = require(args.knexPath);

const DIALECT_CONFIG = {
  pg: { client: 'pg' },
  mysql: { client: 'mysql' },
  mssql: { client: 'mssql' },
  sqlite3: { client: 'sqlite3', useNullAsDefault: true },
  oracledb: { client: 'oracledb' },
  cockroachdb: { client: 'cockroachdb' },
  mariadb: { client: 'mariadb' },
};

function buildReportQuery(db, rotatingColumn) {
  return db('report_rows')
    .select(['id', 'tenant_id', rotatingColumn, 'created_at'])
    .where('status', 'active')
    .where('tenant_id', 42)
    .groupBy(['tenant_id', rotatingColumn])
    .orderBy([
      { column: rotatingColumn, order: 'desc' },
      { column: 'id', order: 'asc' },
    ])
    .toSQL();
}

function runTimedLoop(label, iterations, assemble) {
  let checksum = 0;
  let lastSql = '';

  for (let i = 0; i < args.warmup && i < iterations; i++) {
    const result = assemble(i);
    checksum += result.sql.length;
  }

  const samples = [];
  for (let round = 0; round < args.rounds; round++) {
    const start = performance.now();
    for (let i = 0; i < iterations; i++) {
      const result = assemble(i);
      checksum += result.sql.length + result.bindings.length;
      lastSql = result.sql;
    }
    const elapsedMs = performance.now() - start;
    samples.push(elapsedMs / iterations);
  }

  samples.sort((a, b) => a - b);
  const medianPerOpMs = samples[Math.floor(samples.length / 2)];
  const minPerOpMs = samples[0];

  return {
    label,
    iterations,
    rounds: args.rounds,
    perOpNsMedian: Math.round(medianPerOpMs * 1e6),
    perOpNsMin: Math.round(minPerOpMs * 1e6),
    queriesPerSecondMedian: Math.round(1000 / medianPerOpMs),
    checksum,
    sampleSql: lastSql,
  };
}

function memorySnapshot() {
  if (typeof global.gc === 'function') global.gc();
  const usage = process.memoryUsage();
  return {
    rssBytes: usage.rss,
    heapUsedBytes: usage.heapUsed,
    heapTotalBytes: usage.heapTotal,
    externalBytes: usage.external,
    arrayBuffersBytes: usage.arrayBuffers || 0,
  };
}

function cacheStats(db) {
  const client = db.client;
  if (client && typeof client.identifierCacheStats === 'function') {
    return client.identifierCacheStats();
  }
  if (client && client._identifierWrapCache instanceof Map) {
    let approxBytes = 0;
    for (const [key, value] of client._identifierWrapCache) {
      approxBytes += key.length * 2 + value.length * 2 + 64;
    }
    return { entries: client._identifierWrapCache.size, approxBytes };
  }
  return { entries: 0, approxBytes: 0, cached: false };
}

function runMemoryProbe() {
  const db = knex(DIALECT_CONFIG[args.dialect] || { client: args.dialect });

  for (let i = 0; i < 200; i++) {
    buildReportQuery(db, `warm_column_${i % 16}`);
  }

  const before = memorySnapshot();
  const cacheBefore = cacheStats(db);

  let checksum = 0;
  for (let i = 0; i < args.names; i++) {
    const column = `rot_col_${i}`;
    const result = buildReportQuery(db, column);
    checksum += result.sql.length;
  }

  const after = memorySnapshot();
  const cacheAfter = cacheStats(db);

  db.destroy();

  return {
    names: args.names,
    checksum,
    before,
    after,
    growth: {
      rssBytes: after.rssBytes - before.rssBytes,
      heapUsedBytes: after.heapUsedBytes - before.heapUsedBytes,
    },
    cacheBefore,
    cacheAfter,
  };
}

function runTimeProbe() {
  const db = knex(DIALECT_CONFIG[args.dialect] || { client: args.dialect });
  const results = [];

  if (args.pattern === 'all' || args.pattern === 'repeat-build') {
    results.push(
      runTimedLoop('repeat-build', args.iters, () =>
        buildReportQuery(db, 'fixed_report_column')
      )
    );
  }

  if (args.pattern === 'all' || args.pattern === 'repeat-compile') {
    const builder = db('report_rows')
      .select(['id', 'tenant_id', 'fixed_report_column', 'created_at'])
      .where('status', 'active')
      .where('tenant_id', 42)
      .groupBy(['tenant_id', 'fixed_report_column'])
      .orderBy([
        { column: 'fixed_report_column', order: 'desc' },
        { column: 'id', order: 'asc' },
      ]);
    results.push(
      runTimedLoop('repeat-compile', args.iters, () => builder.toSQL())
    );
  }

  if (args.pattern === 'all' || args.pattern === 'rotate') {
    const rotateIters = Math.max(args.iters, args.names);
    results.push(
      runTimedLoop(`rotate-${args.names}-names`, rotateIters, (i) =>
        buildReportQuery(db, `rot_col_${i % args.names}`)
      )
    );
  }

  db.destroy();
  return results;
}

function main() {
  const report = {
    tool: 'knex-sql-assembly-bench',
    knexPath: args.knexPath,
    dialect: args.dialect,
    node: process.version,
    platform: process.platform,
    mode: args.mode,
    args,
  };

  if (args.mode === 'time' || args.mode === 'both') {
    report.time = runTimeProbe();
  }
  if (args.mode === 'memory' || args.mode === 'both') {
    report.memory = runMemoryProbe();
  }

  process.stdout.write(`BENCH_RESULT ${JSON.stringify(report)}\n`);
}

main();
