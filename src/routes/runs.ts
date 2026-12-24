import { and, desc, eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import path from 'node:path';
import { db } from '../db/index.js';
import { attachments, runs, testCases, testDetails } from '../db/schema.js';
import { buildRunsWhere, resolveQueryProjectId } from '../services/auth.js';
import {
  BUCKET_NAME,
  getPresignedDownloadUrl,
  getPresignedUploadUrl,
} from '../services/storage.js';
import type { Env } from '../types.js';

export const runsRouter = new Hono<Env>();

/**
 * Treats null, undefined, empty strings, and empty arrays as absent JSON payload values.
 *
 * @param value - Raw JSON field received from the ingestion payload.
 * @returns The original value, or null when it carries no content.
 */
function jsonIfPresent<T>(value: T | null | undefined): T | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string' && value === '') return null;
  if (Array.isArray(value) && (value as T[]).length === 0) return null;
  return value;
}

/**
 * Parses a positive integer query parameter with optional upper bound.
 *
 * @param raw - Raw query string value.
 * @param fallback - Default value when missing or invalid.
 * @param max - Optional inclusive upper bound.
 * @returns Normalized positive integer.
 */
function parsePositiveInt(raw: string | undefined, fallback: number, max?: number): number {
  const parsed = Number.parseInt(raw || '', 10);
  if (!Number.isFinite(parsed) || parsed < 1) {
    return fallback;
  }
  return max !== undefined ? Math.min(parsed, max) : parsed;
}

/**
 * Parses a JSON request body and ensures it is a plain JSON object.
 *
 * @param c - Hono request context.
 * @returns Parsed object, or null when the body is invalid JSON or not an object.
 */
async function readJsonObject(c: {
  req: { json: () => Promise<unknown> };
}): Promise<Record<string, unknown> | null> {
  try {
    const parsed = await c.req.json();
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * Resolves `{N}` sequence placeholders in `rawTestRunName` using recent tenant runs.
 * Acquires a transaction-scoped advisory lock per tenant to avoid duplicate numbers
 * under concurrent uploads.
 *
 * @param tx - Active Drizzle transaction or database handle.
 * @param tenantId - Authenticated tenant ID.
 * @param runName - Fallback run name provided by the client.
 * @param rawTestRunName - Optional unexpanded template containing `{N}`.
 * @returns Resolved run name.
 */
async function resolveRunName(
  tx: Pick<typeof db, 'select' | 'execute'>,
  tenantId: string,
  runName: string,
  rawTestRunName: unknown
): Promise<string> {
  if (typeof rawTestRunName !== 'string' || !rawTestRunName.includes('{N}')) {
    return runName;
  }

  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${tenantId}))`);

  const recentRuns = await tx
    .select({ runName: runs.runName })
    .from(runs)
    .where(eq(runs.tenantId, tenantId))
    .orderBy(desc(runs.startedAt))
    .limit(100);

  let maxNumberFound = 0;
  for (const item of recentRuns) {
    if (!item.runName) continue;
    const match = item.runName.match(/#(\d+)\b/);
    if (match) {
      const num = parseInt(match[1], 10);
      if (!Number.isNaN(num) && num > maxNumberFound) {
        maxNumberFound = num;
      }
    }
  }
  const nextN = maxNumberFound > 0 ? maxNumberFound + 1 : recentRuns.length + 1;
  return rawTestRunName.replaceAll('{N}', String(nextN));
}

interface IncomingAttachmentNotice {
  severity: 'warning' | 'error';
  category: string;
  reason: string;
  attachment: {
    name: string;
    sizeBytes?: number;
    testFile?: string;
    testTitle?: string;
    project?: string;
    testId?: string;
  };
}

const MAX_STRING_NOTICES = 100;
const MAX_NOTICE_STRING_LENGTH = 1000;
const MAX_ATTACHMENT_NOTICES = 1000;
const MAX_ATTACHMENT_FIELD_LENGTH = 256;

/**
 * Validates and normalizes an optional array of notice strings (`configWarnings` / `systemNotices`).
 *
 * @param value - Raw field from the ingestion payload.
 * @param fieldName - Field name used in validation error messages.
 * @returns Normalized string array (or null when absent/empty), or an error message on invalid input.
 */
function parseOptionalStringArray(
  value: unknown,
  fieldName: string
): { ok: true; value: string[] | null } | { ok: false; error: string } {
  if (value === undefined || value === null) {
    return { ok: true, value: null };
  }
  if (!Array.isArray(value)) {
    return { ok: false, error: `${fieldName} must be an array of strings` };
  }
  if (value.length > MAX_STRING_NOTICES) {
    return { ok: false, error: `${fieldName} exceeds maximum length of ${MAX_STRING_NOTICES}` };
  }
  const normalized: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') {
      return { ok: false, error: `${fieldName} must contain only strings` };
    }
    const trimmed = item.trim();
    if (trimmed.length > MAX_NOTICE_STRING_LENGTH) {
      return {
        ok: false,
        error: `${fieldName} entries must not exceed ${MAX_NOTICE_STRING_LENGTH} characters`,
      };
    }
    if (trimmed) {
      normalized.push(trimmed);
    }
  }
  return { ok: true, value: jsonIfPresent(normalized) };
}

/**
 * Validates and normalizes an optional array of structured attachment upload notices.
 *
 * Validates `severity` (`'warning' | 'error'`), non-empty `category` (forward-compatible string),
 * non-empty `reason`, non-empty `attachment.name`, integer `sizeBytes`, and bounded lengths.
 *
 * @param value - Raw `notices` field from the ingestion payload.
 * @returns Normalized notice array (or null when absent/empty), or an error message on invalid input.
 */
function parseOptionalAttachmentNotices(
  value: unknown
): { ok: true; value: IncomingAttachmentNotice[] | null } | { ok: false; error: string } {
  if (value === undefined || value === null) {
    return { ok: true, value: null };
  }
  if (!Array.isArray(value)) {
    return { ok: false, error: 'notices must be an array' };
  }
  if (value.length > MAX_ATTACHMENT_NOTICES) {
    return { ok: false, error: `notices exceeds maximum length of ${MAX_ATTACHMENT_NOTICES}` };
  }
  const normalized: IncomingAttachmentNotice[] = [];
  for (let i = 0; i < value.length; i++) {
    const entry = value[i];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      return { ok: false, error: `notices[${i}] must be an object` };
    }
    const obj = entry as Record<string, unknown>;
    if (obj.severity !== 'warning' && obj.severity !== 'error') {
      return { ok: false, error: `notices[${i}].severity must be "warning" or "error"` };
    }
    const category = typeof obj.category === 'string' ? obj.category.trim() : '';
    if (!category || category.length > MAX_ATTACHMENT_FIELD_LENGTH) {
      return {
        ok: false,
        error: `notices[${i}].category must be a non-empty string up to ${MAX_ATTACHMENT_FIELD_LENGTH} characters`,
      };
    }
    const reason = typeof obj.reason === 'string' ? obj.reason.trim() : '';
    if (!reason || reason.length > MAX_NOTICE_STRING_LENGTH) {
      return {
        ok: false,
        error: `notices[${i}].reason must be a non-empty string up to ${MAX_NOTICE_STRING_LENGTH} characters`,
      };
    }
    const rawAtt = obj.attachment;
    if (!rawAtt || typeof rawAtt !== 'object' || Array.isArray(rawAtt)) {
      return { ok: false, error: `notices[${i}].attachment must be an object` };
    }
    const att = rawAtt as Record<string, unknown>;
    const name = typeof att.name === 'string' ? att.name.trim() : '';
    if (!name || name.length > MAX_ATTACHMENT_FIELD_LENGTH) {
      return {
        ok: false,
        error: `notices[${i}].attachment.name must be a non-empty string up to ${MAX_ATTACHMENT_FIELD_LENGTH} characters`,
      };
    }
    const attachment: IncomingAttachmentNotice['attachment'] = { name };
    if (typeof att.sizeBytes === 'number') {
      if (!Number.isInteger(att.sizeBytes) || att.sizeBytes < 0) {
        return {
          ok: false,
          error: `notices[${i}].attachment.sizeBytes must be a non-negative integer`,
        };
      }
      attachment.sizeBytes = att.sizeBytes;
    }
    if (typeof att.testFile === 'string' && att.testFile.trim()) {
      attachment.testFile = att.testFile.trim().slice(0, MAX_NOTICE_STRING_LENGTH);
    }
    if (typeof att.testTitle === 'string' && att.testTitle.trim()) {
      attachment.testTitle = att.testTitle.trim().slice(0, MAX_NOTICE_STRING_LENGTH);
    }
    if (typeof att.project === 'string' && att.project.trim()) {
      attachment.project = att.project.trim().slice(0, MAX_ATTACHMENT_FIELD_LENGTH);
    }
    if (typeof att.testId === 'string' && att.testId.trim()) {
      attachment.testId = att.testId.trim().slice(0, MAX_NOTICE_STRING_LENGTH);
    }
    normalized.push({
      severity: obj.severity,
      category,
      reason,
      attachment,
    });
  }
  return { ok: true, value: jsonIfPresent(normalized) };
}

/**
 * GET /api/v1/runs - Paginated list of runs for the tenant
 */
runsRouter.get('/', async (c) => {
  const tenantId = c.get('tenantId');
  const projectFilter = resolveQueryProjectId(c);
  if (!projectFilter.ok) {
    return c.json({ error: projectFilter.error }, 403);
  }

  const page = parsePositiveInt(c.req.query('page'), 1);
  const limit = parsePositiveInt(c.req.query('limit'), 20, 100);
  const offset = (page - 1) * limit;

  const whereClause = buildRunsWhere(tenantId, projectFilter);

  const [tenantRuns, [countResult]] = await Promise.all([
    db.query.runs.findMany({
      where: whereClause,
      columns: { notices: false },
      orderBy: [desc(runs.startedAt)],
      limit,
      offset,
    }),
    db
      .select({ count: sql<number>`count(*)::int` })
      .from(runs)
      .where(whereClause),
  ]);

  const total = countResult?.count ?? 0;

  return c.json({
    data: tenantRuns,
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit),
    },
  });
});

interface IncomingTestCase {
  id?: string;
  file: string;
  suite?: string | null;
  title: string;
  project?: string | null;
  status: string;
  durationMs?: number;
  attempts?: number;
  failedAttempts?: number;
  passedOnRetry?: number;
  errorMessage?: string | null;
  errorLine?: number | null;
  errorFile?: string | null;
  tags?: string[];
  errorStack?: string | null;
  stepsJson?: unknown;
  failedAttemptsJson?: unknown;
  stdoutJson?: unknown;
  stderrJson?: unknown;
}

interface IncomingAttachment {
  testId?: string;
  file?: string;
  title?: string;
  project?: string;
  status?: string;
  name: string;
  contentType?: string;
  s3Key?: string;
  storageKey?: string;
  s3Url?: string;
  storageUrl?: string;
  bodyText?: string;
  sizeBytes?: number;
}

/**
 * POST /api/v1/runs - Ingest a completed test run
 */
runsRouter.post('/', async (c) => {
  const tenantId = c.get('tenantId');
  const scopedProjectId = c.get('scopedProjectId');
  const rawBody = await readJsonObject(c);
  if (!rawBody) {
    return c.json({ error: 'Request body must be a valid JSON object' }, 400);
  }

  const {
    runId,
    runName,
    rawTestRunName,
    executorName,
    executorEmail,
    projectId,
    projectName,
    startedAt,
    endedAt,
    runDurationMs,
    runSequentialDurationMs,
    runTotal,
    runPassed,
    runFlaky = 0,
    runFailed,
    runSkipped,
    runTimedOut = 0,
    runInterrupted = 0,
    runWorkers,
    runProjects,
    stepAssertions = 0,
    stepActions = 0,
    stepNetwork = 0,
    stepHooks = 0,
    stepWaits = 0,
    stepOthers = 0,
    gitBranch,
    gitCommit,
    gitCommitFull,
    runnerVersion,
    runner,
    osName,
    executionEnvironment,
    testEnvironment,
    configWarnings: rawConfigWarnings,
    systemNotices: rawSystemNotices,
    notices: rawNotices,
    testCases: rawTestCases = [],
    attachments: rawAttachments = [],
  } = rawBody;

  if (
    typeof runId !== 'string' ||
    !runId ||
    typeof runName !== 'string' ||
    !runName ||
    typeof startedAt !== 'string' ||
    !startedAt ||
    typeof endedAt !== 'string' ||
    !endedAt
  ) {
    return c.json(
      { error: 'Missing required run fields (runId, runName, startedAt, endedAt)' },
      400
    );
  }

  if (!Array.isArray(rawTestCases) || !Array.isArray(rawAttachments)) {
    return c.json({ error: 'testCases and attachments must be arrays' }, 400);
  }

  const parsedConfigWarnings = parseOptionalStringArray(rawConfigWarnings, 'configWarnings');
  if (!parsedConfigWarnings.ok) {
    return c.json({ error: parsedConfigWarnings.error }, 400);
  }

  const parsedSystemNotices = parseOptionalStringArray(rawSystemNotices, 'systemNotices');
  if (!parsedSystemNotices.ok) {
    return c.json({ error: parsedSystemNotices.error }, 400);
  }

  const parsedNotices = parseOptionalAttachmentNotices(rawNotices);
  if (!parsedNotices.ok) {
    return c.json({ error: parsedNotices.error }, 400);
  }

  const incomingProjectId =
    typeof projectId === 'string' && projectId.trim() ? projectId.trim() : undefined;
  const incomingProjectName =
    typeof projectName === 'string' && projectName.trim() ? projectName.trim() : undefined;

  if (!incomingProjectId) {
    return c.json({ error: 'Missing required run field: projectId' }, 400);
  }

  if (scopedProjectId && incomingProjectId !== scopedProjectId) {
    return c.json({ error: 'API key is not authorized for the requested projectId' }, 403);
  }

  const resolvedProjectId = incomingProjectId;
  const resolvedProjectName = incomingProjectName ?? incomingProjectId;

  const incomingTestCases = rawTestCases as IncomingTestCase[];
  const incomingAttachments = rawAttachments as IncomingAttachment[];

  const startedAtDate = new Date(startedAt);
  const endedAtDate = new Date(endedAt);
  if (Number.isNaN(startedAtDate.getTime()) || Number.isNaN(endedAtDate.getTime())) {
    return c.json({ error: 'Invalid startedAt or endedAt timestamp' }, 400);
  }

  // Atomic transaction for run ingestion and related test case / details records
  let resolvedRunName = runName;
  let tenantConflict = false;

  await db.transaction(async (tx) => {
    resolvedRunName = await resolveRunName(tx, tenantId, runName, rawTestRunName);

    const runValues = {
      runName: resolvedRunName,
      rawTestRunName: typeof rawTestRunName === 'string' && rawTestRunName ? rawTestRunName : null,
      executorName: typeof executorName === 'string' && executorName ? executorName : null,
      executorEmail: typeof executorEmail === 'string' && executorEmail ? executorEmail : null,
      projectId: resolvedProjectId,
      projectName: resolvedProjectName,
      startedAt: startedAtDate,
      endedAt: endedAtDate,
      runDurationMs: Number(runDurationMs) || 0,
      runSequentialDurationMs: runSequentialDurationMs ? Number(runSequentialDurationMs) : null,
      runTotal: Number(runTotal) || 0,
      runPassed: Number(runPassed) || 0,
      runFlaky: Number(runFlaky) || 0,
      runFailed: Number(runFailed) || 0,
      runSkipped: Number(runSkipped) || 0,
      runTimedOut: Number(runTimedOut) || 0,
      runInterrupted: Number(runInterrupted) || 0,
      runWorkers: runWorkers ? Number(runWorkers) : null,
      runProjects: runProjects ? Number(runProjects) : null,
      stepAssertions: Number(stepAssertions) || 0,
      stepActions: Number(stepActions) || 0,
      stepNetwork: Number(stepNetwork) || 0,
      stepHooks: Number(stepHooks) || 0,
      stepWaits: Number(stepWaits) || 0,
      stepOthers: Number(stepOthers) || 0,
      gitBranch: typeof gitBranch === 'string' && gitBranch ? gitBranch : null,
      gitCommit: typeof gitCommit === 'string' && gitCommit ? gitCommit : null,
      gitCommitFull: typeof gitCommitFull === 'string' && gitCommitFull ? gitCommitFull : null,
      runnerVersion: typeof runnerVersion === 'string' && runnerVersion ? runnerVersion : null,
      runner: typeof runner === 'string' && runner ? runner : null,
      osName: typeof osName === 'string' && osName ? osName : null,
      executionEnvironment:
        typeof executionEnvironment === 'string' && executionEnvironment.trim()
          ? executionEnvironment.trim()
          : null,
      testEnvironment:
        typeof testEnvironment === 'string' && testEnvironment.trim()
          ? testEnvironment.trim()
          : null,
      configWarnings: parsedConfigWarnings.value,
      systemNotices: parsedSystemNotices.value,
      notices: parsedNotices.value,
    };

    // Insert or update run only when owned by the same tenant
    const savedRun = await tx
      .insert(runs)
      .values({
        id: runId,
        tenantId,
        ...runValues,
      })
      .onConflictDoUpdate({
        target: runs.id,
        set: runValues,
        setWhere: eq(runs.tenantId, tenantId),
      })
      .returning({ id: runs.id });

    if (savedRun.length === 0) {
      tenantConflict = true;
      return;
    }

    // Batch insert lightweight test cases
    const testCaseRows = [];
    const testDetailRows = [];

    for (const tc of incomingTestCases) {
      const testId = tc.id || `${runId}::${tc.project || 'default'}::${tc.file}::${tc.title}`;
      testCaseRows.push({
        id: testId,
        runId,
        tenantId,
        file: tc.file,
        suite: tc.suite || null,
        title: tc.title,
        project: tc.project || null,
        status: tc.status,
        durationMs: Number(tc.durationMs) || 0,
        attempts: Number(tc.attempts) || 1,
        failedAttempts: Number(tc.failedAttempts) || 0,
        passedOnRetry: Number(tc.passedOnRetry) || 0,
        errorMessage: tc.errorMessage || null,
        errorLine: tc.errorLine ? Number(tc.errorLine) : null,
        errorFile: tc.errorFile || null,
        tags: tc.tags || [],
      });

      const errorStack = typeof tc.errorStack === 'string' && tc.errorStack ? tc.errorStack : null;
      const stepsJson = jsonIfPresent(tc.stepsJson);
      const failedAttemptsJson = jsonIfPresent(tc.failedAttemptsJson);
      const stdoutJson = jsonIfPresent(tc.stdoutJson);
      const stderrJson = jsonIfPresent(tc.stderrJson);

      if (errorStack || stepsJson || failedAttemptsJson || stdoutJson || stderrJson) {
        testDetailRows.push({
          testId,
          errorStack,
          stepsJson,
          failedAttemptsJson,
          stdoutJson,
          stderrJson,
        });
      }
    }

    // Chunked batch insertion (500 per batch stays well below PG's 65,535 bind parameter limit)
    const BATCH_SIZE = 500;
    for (let i = 0; i < testCaseRows.length; i += BATCH_SIZE) {
      const chunk = testCaseRows.slice(i, i + BATCH_SIZE);
      await tx.insert(testCases).values(chunk).onConflictDoNothing();
    }

    for (let i = 0; i < testDetailRows.length; i += BATCH_SIZE) {
      const chunk = testDetailRows.slice(i, i + BATCH_SIZE);
      await tx.insert(testDetails).values(chunk).onConflictDoNothing();
    }

    // Replace any prior attachments for this run so re-ingestion is idempotent
    await tx
      .delete(attachments)
      .where(and(eq(attachments.runId, runId), eq(attachments.tenantId, tenantId)));

    // Batch insert attachments metadata
    if (incomingAttachments.length > 0) {
      const attachmentRows = incomingAttachments.map((att) => {
        const testId =
          att.testId ||
          (att.file && att.title
            ? `${runId}::${att.project || 'default'}::${att.file}::${att.title}`
            : null);
        const key = att.storageKey || att.s3Key || '';
        const url = att.storageUrl || att.s3Url || null;
        return {
          runId,
          tenantId,
          testId,
          testFile: att.file || '',
          testTitle: att.title || '',
          testStatus: att.status || null,
          project: att.project || null,
          name: att.name,
          contentType: att.contentType || null,
          s3Key: key,
          s3Url: url,
          bodyText: att.bodyText || null,
          sizeBytes: att.sizeBytes ? Number(att.sizeBytes) : null,
        };
      });

      for (let i = 0; i < attachmentRows.length; i += BATCH_SIZE) {
        const chunk = attachmentRows.slice(i, i + BATCH_SIZE);
        await tx.insert(attachments).values(chunk);
      }
    }
  });

  if (tenantConflict) {
    return c.json({ error: 'Run ID already exists for another tenant' }, 409);
  }

  return c.json({ success: true, runId, runName: resolvedRunName }, 201);
});

/**
 * GET /api/v1/runs/:runId - Fetch run summary, test cases overview, and attachments
 */
runsRouter.get('/:runId', async (c) => {
  const tenantId = c.get('tenantId');
  const scopedProjectId = c.get('scopedProjectId');
  const runId = c.req.param('runId');

  const run = await db.query.runs.findFirst({
    where: and(eq(runs.id, runId), eq(runs.tenantId, tenantId)),
  });

  if (!run) {
    return c.json({ error: 'Run not found' }, 404);
  }

  if (scopedProjectId && run.projectId !== scopedProjectId) {
    return c.json({ error: 'API key is not authorized for this project' }, 403);
  }

  const [runTestCases, runAttachments] = await Promise.all([
    db.query.testCases.findMany({
      where: and(eq(testCases.runId, runId), eq(testCases.tenantId, tenantId)),
    }),
    db.query.attachments.findMany({
      where: and(eq(attachments.runId, runId), eq(attachments.tenantId, tenantId)),
    }),
  ]);

  return c.json({
    run,
    testCases: runTestCases,
    attachments: runAttachments,
  });
});

/**
 * GET /api/v1/runs/:runId/tests/:testId - Lazy load detailed execution traces, steps, and logs
 */
runsRouter.get('/:runId/tests/:testId', async (c) => {
  const tenantId = c.get('tenantId');
  const scopedProjectId = c.get('scopedProjectId');
  const runId = c.req.param('runId');
  const testId = c.req.param('testId');

  const [run, testCase] = await Promise.all([
    scopedProjectId
      ? db.query.runs.findFirst({
          where: and(eq(runs.id, runId), eq(runs.tenantId, tenantId)),
          columns: { projectId: true },
        })
      : Promise.resolve(undefined),
    db.query.testCases.findFirst({
      where: and(
        eq(testCases.id, testId),
        eq(testCases.runId, runId),
        eq(testCases.tenantId, tenantId)
      ),
    }),
  ]);

  if (scopedProjectId) {
    if (!run) {
      return c.json({ error: 'Run not found' }, 404);
    }
    if (run.projectId !== scopedProjectId) {
      return c.json({ error: 'API key is not authorized for this project' }, 403);
    }
  }

  if (!testCase) {
    return c.json({ error: 'Test case not found' }, 404);
  }

  const [details, testAttachmentsList] = await Promise.all([
    db.query.testDetails.findFirst({
      where: eq(testDetails.testId, testId),
    }),
    db.query.attachments.findMany({
      where: and(
        eq(attachments.runId, runId),
        eq(attachments.testId, testId),
        eq(attachments.tenantId, tenantId)
      ),
    }),
  ]);

  // Attach signed download URLs for non-inline attachments
  const attachmentsWithUrls = await Promise.all(
    testAttachmentsList.map(async (att) => {
      let downloadUrl = att.s3Url;
      if (!downloadUrl && att.s3Key) {
        try {
          downloadUrl = await getPresignedDownloadUrl(att.s3Key);
        } catch {
          downloadUrl = null;
        }
      }
      return {
        ...att,
        url: downloadUrl,
      };
    })
  );

  return c.json({
    ...testCase,
    details: details || null,
    attachments: attachmentsWithUrls,
  });
});

/**
 * Default client attachment upload timeout hint (ms) returned by the presign endpoint.
 * Mirrors `DEFAULT_ATTACHMENT_UPLOAD_TIMEOUT_MS` in `@zen-reports/zen-core` and must stay
 * at or below the 3600s presigned URL expiry.
 */
const DEFAULT_ATTACHMENT_UPLOAD_TIMEOUT_MS = 300_000;

/**
 * POST /api/v1/runs/:runId/attachments/presign - Request presigned upload URL for binary attachment
 */
runsRouter.post('/:runId/attachments/presign', async (c) => {
  const tenantId = c.get('tenantId');
  const scopedProjectId = c.get('scopedProjectId');
  const runId = c.req.param('runId');
  const rawBody = await readJsonObject(c);
  if (!rawBody) {
    return c.json({ error: 'Request body must be a valid JSON object' }, 400);
  }
  const { fileName, contentType, projectId } = rawBody;

  if (scopedProjectId) {
    const incomingProjectId =
      typeof projectId === 'string' && projectId.trim() ? projectId.trim() : undefined;
    if (incomingProjectId && incomingProjectId !== scopedProjectId) {
      return c.json({ error: 'API key is not authorized for the requested projectId' }, 403);
    }
    const existingRun = await db.query.runs.findFirst({
      where: and(eq(runs.id, runId), eq(runs.tenantId, tenantId)),
      columns: { projectId: true },
    });
    if (existingRun && existingRun.projectId !== scopedProjectId) {
      return c.json({ error: 'API key is not authorized for this project' }, 403);
    }
  }

  if (
    typeof fileName !== 'string' ||
    !fileName ||
    typeof contentType !== 'string' ||
    !contentType
  ) {
    return c.json({ error: 'fileName and contentType are required' }, 400);
  }

  // Security: prevent path traversal attacks by stripping directories from fileName
  const sanitizedFileName = path.basename(fileName).replace(/[^a-zA-Z0-9._-]/g, '_');
  const safeContentType = contentType.slice(0, 100);

  const s3Key = `${tenantId}/${runId}/${Date.now()}-${sanitizedFileName}`;
  const { uploadUrl, headers } = await getPresignedUploadUrl(s3Key, safeContentType);

  return c.json({
    uploadUrl,
    headers: headers || {},
    s3Key,
    storageKey: s3Key,
    bucket: BUCKET_NAME,
    uploadTimeoutMs: DEFAULT_ATTACHMENT_UPLOAD_TIMEOUT_MS,
  });
});
