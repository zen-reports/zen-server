import { Hono } from 'hono';
import { desc, eq, and, inArray, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { runs, testCases } from '../db/schema.js';
import type { Env } from '../types.js';

export const historyRouter = new Hono<Env>();

/**
 * Computes pass rate percentage capped at 100.
 *
 * @param total - Total test count.
 * @param passed - Passed test count.
 * @param flaky - Flaky test count.
 * @returns Rounded pass rate percentage, or null if total is 0.
 */
function computePassRate(total: number, passed: number, flaky: number): number | null {
  if (total <= 0) return null;
  return Math.min(100, Math.round(((passed + flaky) / total) * 100));
}

historyRouter.get('/', async (c) => {
  const tenantId = c.get('tenantId');
  const rawWindow = Number(c.req.query('windowSize') ?? 50);
  const windowSize = Number.isFinite(rawWindow) && rawWindow > 0 ? Math.min(200, rawWindow) : 50;

  const recentRuns = await db
    .select()
    .from(runs)
    .where(eq(runs.tenantId, tenantId))
    .orderBy(desc(runs.startedAt))
    .limit(windowSize);

  if (recentRuns.length === 0) {
    return c.json({
      schemaVersion: 1,
      windowSize,
      runs: [],
      flaky: [],
      regressions: [],
      slowest: [],
      files: [],
    });
  }

  // Chronological oldest-first order (matching SqliteHistoryStore.getHistoryData)
  const orderedRuns = [...recentRuns].reverse();
  const runIds = orderedRuns.map((r) => r.id);

  const [projectRows, fileCountRows, flakyRows, slowestRows, fileRows, regressionRows] =
    await Promise.all([
      db
        .select({
          runId: testCases.runId,
          project: testCases.project,
          totalDuration: sql<number>`COALESCE(SUM(${testCases.durationMs}), 0)::int`,
        })
        .from(testCases)
        .where(and(eq(testCases.tenantId, tenantId), inArray(testCases.runId, runIds)))
        .groupBy(testCases.runId, testCases.project),

      db
        .select({
          runId: testCases.runId,
          fileCount: sql<number>`COUNT(DISTINCT ${testCases.file})::int`,
        })
        .from(testCases)
        .where(and(eq(testCases.tenantId, tenantId), inArray(testCases.runId, runIds)))
        .groupBy(testCases.runId),

      db.execute(sql`
        SELECT
          tc.title,
          tc.file,
          MAX(tc.suite) AS suite,
          tc.project,
          COUNT(*)::int AS total_runs,
          SUM(CASE WHEN tc.status = 'passed' THEN 1 ELSE 0 END)::int AS passed_runs,
          SUM(CASE WHEN tc.status IN ('failed', 'timedOut', 'interrupted') THEN 1 ELSE 0 END)::int AS failed_runs,
          0::int AS flaky_runs,
          MAX(CASE WHEN tc.status IN ('failed', 'timedOut', 'interrupted') THEN r.started_at ELSE NULL END) AS last_flaky_at
        FROM test_cases tc
        JOIN runs r ON r.id = tc.run_id AND r.tenant_id = tc.tenant_id
        WHERE tc.tenant_id = ${tenantId} AND tc.run_id IN (${sql.join(
          runIds.map((id) => sql`${id}`),
          sql`, `
        )})
        GROUP BY tc.title, tc.file, tc.project
        HAVING SUM(CASE WHEN tc.status = 'passed' THEN 1 ELSE 0 END) > 0
           AND SUM(CASE WHEN tc.status IN ('failed', 'timedOut', 'interrupted') THEN 1 ELSE 0 END) > 0
        ORDER BY failed_runs DESC, total_runs DESC
        LIMIT 25
      `),

      db.execute(sql`
        WITH ranked AS (
          SELECT
            tc.title,
            tc.file,
            tc.suite,
            tc.project,
            tc.duration_ms,
            tc.status,
            r.started_at,
            ROW_NUMBER() OVER (
              PARTITION BY tc.title, tc.file, tc.project
              ORDER BY r.started_at DESC
            ) AS rn
          FROM test_cases tc
          JOIN runs r ON r.id = tc.run_id AND r.tenant_id = tc.tenant_id
          WHERE tc.tenant_id = ${tenantId} AND tc.run_id IN (${sql.join(
            runIds.map((id) => sql`${id}`),
            sql`, `
          )})
        )
        SELECT
          title,
          file,
          MAX(suite) AS suite,
          project,
          COUNT(*)::int AS runs,
          ROUND(AVG(duration_ms))::int AS avg_duration_ms,
          MAX(duration_ms)::int AS max_duration_ms,
          MAX(CASE WHEN rn = 1 THEN duration_ms ELSE NULL END)::int AS last_duration_ms,
          MAX(CASE WHEN rn = 1 THEN started_at ELSE NULL END) AS last_run_at,
          MAX(CASE WHEN rn = 1 THEN status ELSE NULL END) AS last_run_status
        FROM ranked
        GROUP BY title, file, project
        ORDER BY avg_duration_ms DESC
        LIMIT 15
      `),

      db.execute(sql`
        SELECT
          file,
          COUNT(DISTINCT run_id)::int AS run_count,
          COUNT(*)::int AS test_count,
          SUM(CASE WHEN status IN ('failed', 'timedOut', 'interrupted') THEN 1 ELSE 0 END)::int AS fail_count,
          ROUND(AVG(duration_ms))::int AS avg_duration_ms
        FROM test_cases
        WHERE tenant_id = ${tenantId} AND run_id IN (${sql.join(
          runIds.map((id) => sql`${id}`),
          sql`, `
        )})
        GROUP BY file
        ORDER BY fail_count DESC, avg_duration_ms DESC
        LIMIT 50
      `),

      db.execute(sql`
        WITH ranked AS (
          SELECT
            tc.title,
            tc.file,
            tc.suite,
            tc.project,
            tc.status,
            r.id AS run_id,
            r.run_name,
            r.started_at,
            ROW_NUMBER() OVER (
              PARTITION BY tc.title, tc.file, tc.project
              ORDER BY r.started_at DESC
            ) AS rn
          FROM test_cases tc
          JOIN runs r ON r.id = tc.run_id AND r.tenant_id = tc.tenant_id
          WHERE tc.tenant_id = ${tenantId} AND tc.run_id IN (${sql.join(
            runIds.map((id) => sql`${id}`),
            sql`, `
          )})
        )
        SELECT
          cur.title,
          cur.file,
          cur.suite,
          cur.project,
          cur.run_name AS regressed_in,
          cur.started_at AS regressed_at,
          cur.started_at AS last_run_at,
          cur.status AS last_status
        FROM ranked cur
        JOIN ranked prev
          ON cur.title = prev.title
         AND cur.file = prev.file
         AND COALESCE(cur.project, '') = COALESCE(prev.project, '')
         AND cur.rn = 1
         AND prev.rn = 2
        WHERE cur.status IN ('failed', 'timedOut', 'interrupted')
          AND prev.status = 'passed'
        ORDER BY cur.started_at DESC
        LIMIT 25
      `),
    ]);

  const projectDurationMap = new Map<string, Record<string, number>>();
  for (const row of projectRows) {
    const proj = row.project || 'Default';
    const map = projectDurationMap.get(row.runId) ?? {};
    map[proj] = (map[proj] ?? 0) + Number(row.totalDuration || 0);
    projectDurationMap.set(row.runId, map);
  }

  const fileCountMap = new Map<string, number>();
  for (const row of fileCountRows) {
    fileCountMap.set(row.runId, Number(row.fileCount || 0));
  }

  const mappedRuns = orderedRuns.map((r) => ({
    run_id: r.id,
    run_name: r.runName,
    started_at: r.startedAt.toISOString(),
    ended_at: r.endedAt.toISOString(),
    run_duration_ms: r.runDurationMs,
    run_sequential_duration_ms: r.runSequentialDurationMs ?? undefined,
    run_files: fileCountMap.get(r.id) ?? 0,
    run_total: r.runTotal,
    run_passed: r.runPassed,
    run_flaky: r.runFlaky,
    run_failed: r.runFailed,
    run_skipped: r.runSkipped,
    run_timed_out: r.runTimedOut,
    run_interrupted: r.runInterrupted,
    run_workers: r.runWorkers ?? undefined,
    run_projects: r.runProjects ?? undefined,
    step_assertions: r.stepAssertions,
    step_actions: r.stepActions,
    step_network: r.stepNetwork,
    step_hooks: r.stepHooks,
    step_waits: r.stepWaits,
    step_others: r.stepOthers,
    step_categories: {
      assertions: r.stepAssertions,
      actions: r.stepActions,
      network: r.stepNetwork,
      hooks: r.stepHooks,
      waits: r.stepWaits,
      others: r.stepOthers,
    },
    project_durations: projectDurationMap.get(r.id) ?? undefined,
    pass_rate: computePassRate(r.runTotal, r.runPassed, r.runFlaky),
    git_branch: r.gitBranch ?? undefined,
    git_commit: r.gitCommit ?? undefined,
    git_commit_full: r.gitCommitFull ?? undefined,
    playwright_version: r.playwrightVersion ?? undefined,
    os_name: r.osName ?? undefined,
    executor_name: r.executorName ?? undefined,
    executor_email: r.executorEmail ?? undefined,
  }));

  return c.json({
    schemaVersion: 1,
    windowSize,
    runs: mappedRuns,
    flaky: Array.from(flakyRows),
    regressions: Array.from(regressionRows),
    slowest: Array.from(slowestRows),
    files: Array.from(fileRows),
  });
});
