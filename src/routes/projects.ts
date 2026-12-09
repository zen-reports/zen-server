import { sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { db } from '../db/index.js';
import type { Env } from '../types.js';

export const projectsRouter = new Hono<Env>();

interface ProjectSummaryRow {
  project_id: string;
  project_name: string;
  run_count: number;
  last_run_at: Date | string;
  run_passed: number;
  run_flaky: number;
  run_failed: number;
  run_timed_out: number;
  run_interrupted: number;
}

/**
 * Derives a single summary status string for the latest run of a project.
 *
 * @param row - Latest run outcome counts.
 * @returns `'failed'`, `'passed'`, or `'skipped'`.
 */
function deriveRunStatus(row: ProjectSummaryRow): 'failed' | 'passed' | 'skipped' {
  if (row.run_failed > 0 || row.run_timed_out > 0 || row.run_interrupted > 0) {
    return 'failed';
  }
  if (row.run_passed > 0 || row.run_flaky > 0) {
    return 'passed';
  }
  return 'skipped';
}

/**
 * GET /api/v1/projects - List projects with uploaded runs for the authenticated tenant/scope.
 */
projectsRouter.get('/', async (c) => {
  const tenantId = c.get('tenantId');
  const scopedProjectId = c.get('scopedProjectId');

  const projectFilter = scopedProjectId ? sql`AND r.project_id = ${scopedProjectId}` : sql``;

  const rows = await db.execute(sql`
    WITH ranked AS (
      SELECT
        r.project_id,
        r.project_name,
        r.started_at AS last_run_at,
        r.run_passed,
        r.run_flaky,
        r.run_failed,
        r.run_timed_out,
        r.run_interrupted,
        ROW_NUMBER() OVER (PARTITION BY r.project_id ORDER BY r.started_at DESC) AS rn,
        COUNT(*) OVER (PARTITION BY r.project_id)::int AS run_count
      FROM runs r
      WHERE r.tenant_id = ${tenantId}
        ${projectFilter}
    )
    SELECT
      project_id,
      project_name,
      run_count,
      last_run_at,
      run_passed,
      run_flaky,
      run_failed,
      run_timed_out,
      run_interrupted
    FROM ranked
    WHERE rn = 1
    ORDER BY last_run_at DESC
  `);

  const data = (rows as unknown as ProjectSummaryRow[]).map((row) => ({
    projectId: row.project_id,
    projectName: row.project_name,
    runCount: Number(row.run_count) || 0,
    lastRunAt:
      row.last_run_at instanceof Date
        ? row.last_run_at.toISOString()
        : new Date(row.last_run_at).toISOString(),
    lastRunStatus: deriveRunStatus(row),
  }));

  return c.json({ data });
});
