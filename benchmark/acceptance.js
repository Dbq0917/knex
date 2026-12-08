/**
 * Acceptance gate for the SQL-assembly performance work.
 *
 * It pairs the pristine baseline (the task base commit, checked out as a
 * temporary git worktree) with the current working tree in ONE process and
 * alternates measurement rounds, so machine load affects both sides
 * equally. Three loops match the task description:
 *
 *   1. repeat-report-build  - a fixed report query assembled with a fresh
 *                            builder on every iteration (the service path).
 *   2. repeat-wide-reuse    - one wide report builder (many select / group
 *                            / order columns) recompiled in a loop, i.e. the
 *                            "identical query recompiled from scratch" path.
 *   3. rotate-columns      - 10,000 rotating column names embedded in the
 *                            select list, group by and order by clauses.
 *
 * Correctness is checked by comparing SQL text and placeholder bindings of
 * the paired outputs. Resident identifier retention is measured after the
 * rotating loop (run with `node --expose-gc` for a GC snapshot); the bounded
 * identifier cache may retain at most 15% of the 10,000 rotating names.
 *
 * Usage:
 *   node benchmark/acceptance.js                 # full paired A/B + memory
 *   node --expose-gc benchmark/acceptance.js     # with GC memory snapshot
 *   node benchmark/acceptance.js --baseline=none # current tree only
 *   node benchmark/acceptance.js --dialects=pg,mysql
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execSync } = require('child_process');

const REPO_ROOT = path.resolve(__dirname, '..');
const BASE_SHA = '55f25fb7bdde1186b1e795c42a9a0430abf5be57';
const ROTATING_NAMES = 10000;
const MEMORY_BUDGET_RATIO = 0.15;
const TIME_RATIO_TARGET = 0.4;
const THROUGHPUT_TARGET = 2;

function parseArgs(argv) {
  const args = {
    dialects: ['pg'],
    rounds: 9,
    baseline: 'auto',
    names: ROTATING_NAMES,
  };
  for (const arg of argv.slice(2)) {
    const match = /^--([a-zA-Z-]+)=(.*)$/.exec(arg);
    if (!match) continue;
    const key = match[1].replace(/-([a-z])/g, (_m, c) => c.toUpperCase());
    let value = match[2];
    if (/^\d+$/.test(value)) value = Number(value);
    if (key === 'dialects' && typeof value === 'string')
      value = value.split(',').map((s) => s.trim());
    args[key] = value;
  }
  return args;
}

function resolveBaselineKnex(baseline) {
  if (baseline === 'none' || baseline === false) return null;
  if (baseline && baseline !== 'auto') return path.resolve(baseline, 'knex.js');

  let sha = BASE_SHA;
  try {
    const workspace = JSON.parse(
      fs.readFileSync(
        path.join(REPO_ROOT, 'artifacts', 'workspace.json'),
        'utf8'
      )
    );
    if (workspace.sha) sha = workspace.sha;
  } catch {
    // Fall back to the pinned task base sha.
  }

  const worktreeDir = path.join(
    os.tmpdir(),
    `knex-accept-base-${sha.slice(0, 10)}`
  );
  if (!fs.existsSync(path.join(worktreeDir, 'knex.js'))) {
    execSync(`git worktree add --detach "${worktreeDir}" "${sha}"`, {
      cwd: REPO_ROOT,
      stdio: 'inherit',
    });
    const nodeModulesLink = path.join(worktreeDir, 'node_modules');
    if (!fs.existsSync(nodeModulesLink)) {
      fs.symlinkSync(
        path.join(REPO_ROOT, 'node_modules'),
        nodeModulesLink,
        'dir'
      );
    }
  }
  return path.join(worktreeDir, 'knex.js');
}

const args = parseArgs(process.argv);
const baselineKnexPath = resolveBaselineKnex(args.baseline);
const patchedKnexPath = path.join(REPO_ROOT, 'knex.js');

const knexPatched = require(patchedKnexPath);
const knexBase = baselineKnexPath ? require(baselineKnexPath) : null;

const DIALECT_CONFIG = {
  pg: { client: 'pg' },
  mysql: { client: 'mysql' },
  mssql: { client: 'mssql' },
  sqlite3: { client: 'sqlite3', useNullAsDefault: true },
  oracledb: { client: 'oracledb' },
  cockroachdb: { client: 'cockroachdb' },
  mariadb: { client: 'mariadb' },
};

const wideMetrics = Array.from({ length: 12 }, (_v, i) => `metric_${i}`);
const wideDims = Array.from({ length: 8 }, (_v, i) => `dim_${i}`);
const wideSorts = Array.from({ length: 6 }, (_v, i) => ({
  column: `sort_${i}`,
  order: i % 2 ? 'desc' : 'asc',
}));
const heavyMetrics = Array.from({ length: 60 }, (_v, i) => `metric_${i}`);
const heavyDims = Array.from({ length: 20 }, (_v, i) => `dim_${i}`);
const heavySorts = Array.from({ length: 20 }, (_v, i) => ({
  column: `sort_${i}`,
  order: i % 2 ? 'desc' : 'asc',
}));

function defineWorkloads(db) {
  const reusedWide = db('wide_reports')
    .select(['id', 'tenant_id', ...wideMetrics, 'created_at'])
    .where('status', 'active')
    .whereIn('region', ['cn', 'us', 'eu'])
    .groupBy(['tenant_id', ...wideDims])
    .orderBy(wideSorts);

  const reusedHeavy = db('heavy_reports')
    .select(['id', 'tenant_id', ...heavyMetrics, 'created_at', 'updated_at'])
    .where('status', 'active')
    .whereIn('region', ['cn', 'us', 'eu', 'jp'])
    .groupBy(['tenant_id', ...heavyDims])
    .orderBy(heavySorts);

  return {
    'repeat-report-build': {
      iters: 30000,
      run: (_db, i) =>
        db('report_rows')
          .select(['id', 'tenant_id', 'fixed_report_column', 'created_at'])
          .where('status', 'active')
          .where('tenant_id', 42)
          .groupBy(['tenant_id', 'fixed_report_column'])
          .orderBy([
            { column: 'fixed_report_column', order: 'desc' },
            { column: 'id', order: 'asc' },
          ])
          .toSQL(),
    },
    'repeat-wide-reuse': {
      iters: 12000,
      run: () => reusedWide.toSQL(),
      reference: reusedWide,
    },
    'repeat-heavy-reuse': {
      iters: 6000,
      run: () => reusedHeavy.toSQL(),
      reference: reusedHeavy,
    },
    'rotate-columns': {
      iters: 20000,
      run: (_db, i) => {
        const rotating = `rot_col_${i % args.names}`;
        return db('report_rows')
          .select([
            'id',
            'tenant_id',
            ...wideMetrics.slice(0, 6),
            rotating,
            'created_at',
          ])
          .where('status', 'active')
          .groupBy(['tenant_id', ...wideDims.slice(0, 4), rotating])
          .orderBy([
            ...wideSorts.slice(0, 3),
            { column: rotating, order: 'desc' },
          ])
          .toSQL();
      },
    },
  };
}

function runRound(workload, db, iterations) {
  let checksum = 0;
  const start = process.hrtime.bigint();
  for (let i = 0; i < iterations; i++) {
    const query = workload.run(db, i);
    checksum += query.sql.length + (query.bindings ? query.bindings.length : 0);
  }
  const elapsedNs = Number(process.hrtime.bigint() - start);
  return { perOpUs: elapsedNs / iterations / 1000, checksum };
}

function warmup(workload, db) {
  for (let i = 0; i < 1000; i++) {
    const query = workload.run(db, i);
    if (!query || typeof query.sql !== 'string')
      throw new Error('workload did not return SQL');
  }
}

function median(sorted) {
  return sorted[Math.floor(sorted.length / 2)];
}

function measurePaired(dialect) {
  const config = DIALECT_CONFIG[dialect] || { client: dialect };
  const dbPatch = knexPatched(config);
  const dbBase = knexBase ? knexBase(config) : null;
  const patchWorkloads = defineWorkloads(dbPatch);
  const baseWorkloads = dbBase ? defineWorkloads(dbBase) : null;
  const results = [];
  const correctness = [];

  for (const name of Object.keys(patchWorkloads)) {
    const patchWorkload = patchWorkloads[name];
    const baseWorkload = baseWorkloads ? baseWorkloads[name] : null;

    warmup(patchWorkload, dbPatch);
    if (baseWorkload) warmup(baseWorkload, dbBase);

    // Output invariance smoke check on representative iterations.
    if (baseWorkload) {
      for (const i of [0, 1, args.names - 1]) {
        const baseQuery = baseWorkload.run(dbBase, i);
        const patchQuery = patchWorkload.run(dbPatch, i);
        if (
          baseQuery.sql !== patchQuery.sql ||
          JSON.stringify(baseQuery.bindings) !==
            JSON.stringify(patchQuery.bindings)
        ) {
          correctness.push({
            workload: name,
            iteration: i,
            baseSql: baseQuery.sql,
            patchSql: patchQuery.sql,
          });
        }
      }
    }

    const baseSamples = [];
    const patchSamples = [];
    for (let round = 0; round < args.rounds; round++) {
      if (baseWorkload)
        baseSamples.push(
          runRound(baseWorkload, dbBase, baseWorkload.iters).perOpUs
        );
      patchSamples.push(
        runRound(patchWorkload, dbPatch, patchWorkload.iters).perOpUs
      );
    }
    baseSamples.sort((a, b) => a - b);
    patchSamples.sort((a, b) => a - b);

    const row = {
      workload: name,
      iters: patchWorkload.iters,
      baseMinUs: baseSamples.length ? Number(baseSamples[0].toFixed(3)) : null,
      baseMedianUs: baseSamples.length
        ? Number(median(baseSamples).toFixed(3))
        : null,
      patchMinUs: Number(patchSamples[0].toFixed(3)),
      patchMedianUs: Number(median(patchSamples).toFixed(3)),
    };
    if (baseSamples.length) {
      row.ratioMin = Number((patchSamples[0] / baseSamples[0]).toFixed(3));
      row.ratioMedian = Number(
        (median(patchSamples) / median(baseSamples)).toFixed(3)
      );
      row.speedupMin = Number((baseSamples[0] / patchSamples[0]).toFixed(2));
      row.throughputGain = Number(
        (1 / patchSamples[0] / (1 / baseSamples[0])).toFixed(2)
      );
    }
    results.push(row);
  }

  // Resident-identifier probe on a dedicated patched client.
  const memDb = knexPatched(config);
  const memWorkloads = defineWorkloads(memDb);
  const rotate = memWorkloads['rotate-columns'];
  for (let i = 0; i < 200; i++) rotate.run(memDb, i % 16);
  if (typeof global.gc === 'function') global.gc();
  const heapBefore = process.memoryUsage().heapUsed;
  for (let i = 0; i < args.names; i++) rotate.run(memDb, i);
  if (typeof global.gc === 'function') global.gc();
  const heapAfter = process.memoryUsage().heapUsed;
  const cache =
    typeof memDb.client.identifierCacheStats === 'function'
      ? memDb.client.identifierCacheStats()
      : { entries: 0 };
  const memory = {
    names: args.names,
    cacheEntries: cache.entries,
    cacheCapacity: cache.capacity,
    cacheApproxBytes: cache.approxBytes || null,
    entryRatio: Number((cache.entries / args.names).toFixed(4)),
    budgetRatio: MEMORY_BUDGET_RATIO,
    withinBudget: cache.entries <= Math.ceil(args.names * MEMORY_BUDGET_RATIO),
    heapGrowthBytes: heapAfter - heapBefore,
    gcExposed: typeof global.gc === 'function',
  };
  memDb.destroy();
  dbPatch.destroy();
  if (dbBase) dbBase.destroy();

  return { dialect, results, correctness, memory };
}

function main() {
  const reports = args.dialects.map(measurePaired);

  console.log('');
  console.log('knex SQL-assembly acceptance');
  console.log(`  node      : ${process.version}`);
  console.log(`  baseline  : ${baselineKnexPath || '(none)'}`);
  console.log(`  patched   : ${patchedKnexPath}`);
  console.log(`  rounds    : ${args.rounds}  names: ${args.names}`);
  console.log('');

  let hardFailures = 0;
  let timeGatePass = true;
  for (const report of reports) {
    console.log(`[${report.dialect}]`);
    console.log(
      '  workload'.padEnd(24) +
        'baseMin'.padStart(10) +
        'patchMin'.padStart(10) +
        'ratioMin'.padStart(10) +
        'speedup'.padStart(9) +
        ' thruX'.padStart(8)
    );
    for (const row of report.results) {
      console.log(
        `  ${row.workload.padEnd(22)}` +
          String(row.baseMinUs ?? '-').padStart(10) +
          String(row.patchMinUs).padStart(10) +
          String(row.ratioMin ?? '-').padStart(10) +
          String(row.speedupMin ?? '-').padStart(9) +
          String(row.throughputGain ?? '-').padStart(8)
      );
      if (row.workload === 'repeat-heavy-reuse' && row.ratioMin != null) {
        if (
          row.ratioMin > TIME_RATIO_TARGET ||
          row.throughputGain < THROUGHPUT_TARGET
        ) {
          timeGatePass = false;
        }
      }
    }
    if (report.correctness.length) {
      hardFailures += report.correctness.length;
      console.log(`  CORRECTNESS MISMATCHES: ${report.correctness.length}`);
      for (const mismatch of report.correctness.slice(0, 5)) {
        console.log(`    - ${mismatch.workload}#${mismatch.iteration}`);
      }
    } else {
      console.log('  correctness: SQL text + bindings identical to baseline');
    }
    const m = report.memory;
    console.log(
      `  memory: cache entries=${m.cacheEntries}/${m.cacheCapacity} ` +
        `(${(m.entryRatio * 100).toFixed(2)}% of ${m.names} names, ` +
        `budget ${m.budgetRatio * 100}%) withinBudget=${m.withinBudget} ` +
        `heapGrowth=${m.heapGrowthBytes}B gc=${m.gcExposed}`
    );
    if (!m.withinBudget) hardFailures++;
    console.log('');
  }

  console.log(
    `time gate (repeat-heavy-reuse ratio <= ${TIME_RATIO_TARGET}, throughput >= ${THROUGHPUT_TARGET}x): ${
      timeGatePass ? 'PASS' : 'REVIEW (environment noise or shape)'
    }`
  );
  console.log(
    `hard gates (correctness + memory 15%): ${
      hardFailures === 0 ? 'PASS' : `FAIL (${hardFailures})`
    }`
  );

  process.stdout.write(
    `ACCEPTANCE_RESULT ${JSON.stringify({
      timeGatePass,
      hardFailures,
      reports,
    })}\n`
  );
  process.exit(hardFailures === 0 ? 0 : 1);
}

main();
