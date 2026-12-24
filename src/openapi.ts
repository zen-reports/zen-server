/**
 * OpenAPI 3.0.3 specification for the zen-server HTTP API.
 *
 * This module is the single source of truth for the API contract:
 * - served unauthenticated at `GET /openapi.json` and rendered with Swagger UI
 *   at `GET /docs` (see `src/routes/docs.ts`), and
 * - exported to the static `docs/openapi.json` copy via `npm run openapi:export`
 *   (scripts/export-openapi.ts). Re-run the export after editing this file so
 *   the static copy stays in sync.
 * The `info.version` field is derived from `package.json`, so it never drifts
 * from the published package version.
 */

import packageJson from '../package.json' with { type: 'json' };

/** JSON error payload returned by every failing route. */
const errorSchema = {
  type: 'object',
  properties: {
    error: { type: 'string', description: 'Human-readable error message.' },
  },
  required: ['error'],
} as const;

/** Common error responses referenced by multiple operations. */
const errorResponses = {
  Unauthorized: {
    description: 'Missing API key header (`Authorization: Bearer <key>` or `X-API-Key`).',
    content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
  },
  Forbidden: {
    description:
      'Invalid or revoked API key, read-only key used on a non-GET route, or the key is not authorized for the requested project.',
    content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
  },
  NotFound: {
    description: 'The requested run or test case does not exist for the authenticated tenant.',
    content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
  },
} as const;

/** Security applied to every `/api/v1` operation (both header styles are accepted). */
const apiKeySecurity = [{ bearerAuth: [] }, { apiKey: [] }] as const;

export const openApiSpec = {
  openapi: '3.0.3',
  info: {
    title: 'zen-server API',
    version: packageJson.version,
    description: [
      'Multi-tenant ingestion and reporting API for Zen Reports.',
      '',
      'Test runners (Playwright/Vitest remote mode) ingest completed runs via `POST /api/v1/runs`,',
      'upload binary attachments directly to object storage through presigned URLs,',
      'and dashboards query run history, aggregations, and lazy per-test details.',
      '',
      'All `/api/v1` routes require an API key in `Authorization: Bearer <key>` or `X-API-Key`.',
      'Org-wide keys are read-only across the tenant; project-scoped keys are restricted to their',
      'bound project. See the Authentication section of `docs/api.md` for details.',
    ].join('\n'),
    license: {
      name: 'FSL-1.1-MIT',
      url: 'https://github.com/zen-reports/zen-server/blob/main/LICENSE',
    },
  },
  servers: [{ url: '/', description: 'This server' }],
  tags: [
    { name: 'Health', description: 'Public liveness probe.' },
    { name: 'Runs', description: 'Run ingestion, listing, and per-run details.' },
    { name: 'Tests', description: 'Lazy-loaded heavy per-test execution details.' },
    { name: 'Attachments', description: 'Presigned direct-to-storage attachment uploads.' },
    { name: 'History', description: 'Aggregated cross-run history for dashboards.' },
    { name: 'Projects', description: 'Per-project summaries for the authenticated tenant.' },
  ],
  paths: {
    '/health': {
      get: {
        tags: ['Health'],
        summary: 'Health check',
        description: 'Public health status check. Does not require authentication.',
        security: [],
        operationId: 'getHealth',
        responses: {
          '200': {
            description: 'Service is healthy.',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    status: { type: 'string', example: 'ok' },
                    timestamp: { type: 'string', format: 'date-time' },
                  },
                  required: ['status', 'timestamp'],
                },
              },
            },
          },
        },
      },
    },
    '/api/v1/runs': {
      post: {
        tags: ['Runs'],
        summary: 'Ingest a completed test run',
        description: [
          'Ingests a completed test execution run, test cases, attachment records, and optional',
          'configuration/system/attachment upload notices.',
          'Re-ingesting an existing `runId` owned by the same tenant updates the run record and',
          'replaces its attachment rows idempotently; a `runId` owned by another tenant returns',
          '`409 Conflict`.',
          '',
          'Generate a unique `runId` per execution (e.g. include the start timestamp): a hard-coded',
          '`runId` reused across executions overwrites the previous run instead of creating a new one.',
        ].join('\n'),
        operationId: 'ingestRun',
        security: [...apiKeySecurity],
        requestBody: {
          required: true,
          content: {
            'application/json': { schema: { $ref: '#/components/schemas/RunIngestRequest' } },
          },
        },
        responses: {
          '201': {
            description: 'Run ingested (or updated for the same tenant).',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    success: { type: 'boolean', example: true },
                    runId: { type: 'string' },
                    runName: {
                      type: 'string',
                      description: 'Resolved run name (after `{N}` template expansion).',
                    },
                  },
                  required: ['success', 'runId', 'runName'],
                },
              },
            },
          },
          '400': {
            description:
              'Invalid JSON body, missing required fields (`runId`, `runName`, `projectId`, `startedAt`, `endedAt`), invalid timestamps, or non-array `testCases`/`attachments`.',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
          },
          '403': {
            description:
              'API key invalid/revoked/read-only, or `projectId` does not match the key scope.',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
          },
          '409': {
            description: '`runId` already exists for a different tenant.',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
          },
        },
      },
      get: {
        tags: ['Runs'],
        summary: 'List runs',
        description:
          'Paginated list of test runs for the authenticated tenant (or its bound project for project-scoped keys), newest first.',
        operationId: 'listRuns',
        security: [...apiKeySecurity],
        parameters: [
          {
            name: 'page',
            in: 'query',
            description: 'Page number (1-based).',
            schema: { type: 'integer', minimum: 1, default: 1 },
          },
          {
            name: 'limit',
            in: 'query',
            description: 'Items per page (max 100).',
            schema: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
          },
          {
            name: 'projectId',
            in: 'query',
            description:
              'Filter by project. Org-wide keys may filter to any project; project-scoped keys are always bound to their project and get `403` for a different value.',
            schema: { type: 'string' },
          },
          {
            name: 'executionEnvironment',
            in: 'query',
            description: 'Filter by execution environment (e.g. `ci`, `local`).',
            schema: { type: 'string' },
          },
          {
            name: 'testEnvironment',
            in: 'query',
            description: 'Filter by target SUT environment (e.g. `staging`, `prod`).',
            schema: { type: 'string' },
          },
        ],
        responses: {
          '200': {
            description: 'Paginated run list.',
            content: {
              'application/json': { schema: { $ref: '#/components/schemas/RunListResponse' } },
            },
          },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { $ref: '#/components/responses/Forbidden' },
        },
      },
    },
    '/api/v1/runs/{runId}': {
      get: {
        tags: ['Runs'],
        summary: 'Get a run with its test cases and attachments',
        description:
          'Run summary metrics, lightweight test case rows, and attachment records for a single run.',
        operationId: 'getRun',
        security: [...apiKeySecurity],
        parameters: [
          {
            name: 'runId',
            in: 'path',
            required: true,
            description: 'Run identifier supplied at ingestion time.',
            schema: { type: 'string' },
          },
        ],
        responses: {
          '200': {
            description: 'Run detail payload.',
            content: {
              'application/json': { schema: { $ref: '#/components/schemas/RunDetailResponse' } },
            },
          },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { $ref: '#/components/responses/Forbidden' },
          '404': { $ref: '#/components/responses/NotFound' },
        },
      },
    },
    '/api/v1/runs/{runId}/tests/{testId}': {
      get: {
        tags: ['Tests'],
        summary: 'Get heavy per-test execution details',
        description: [
          'Lazy-loaded execution details for a single test case: step trees, console',
          'stdout/stderr, stack traces, and presigned attachment download URLs.',
          '',
          'Test IDs are structured as `${runId}::${project || "default"}::${file}::${title}`.',
        ].join('\n'),
        operationId: 'getTestDetails',
        security: [...apiKeySecurity],
        parameters: [
          {
            name: 'runId',
            in: 'path',
            required: true,
            schema: { type: 'string' },
          },
          {
            name: 'testId',
            in: 'path',
            required: true,
            schema: { type: 'string' },
          },
        ],
        responses: {
          '200': {
            description:
              'Test case with details and attachments (each attachment carries a `url`).',
            content: {
              'application/json': { schema: { $ref: '#/components/schemas/TestDetailResponse' } },
            },
          },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { $ref: '#/components/responses/Forbidden' },
          '404': { $ref: '#/components/responses/NotFound' },
        },
      },
    },
    '/api/v1/runs/{runId}/attachments/presign': {
      post: {
        tags: ['Attachments'],
        summary: 'Request a presigned attachment upload URL',
        description: [
          'Returns a short-lived presigned PUT URL (or Azure SAS URL) so clients can upload',
          'binary attachments directly to S3, Google Cloud Storage, or Azure Blob Storage',
          'without routing payloads through the API server.',
          '',
          'For Azure Blob Storage, `headers` includes `{"x-ms-blob-type": "BlockBlob"}`, which',
          'clients must transmit with the PUT.',
        ].join('\n'),
        operationId: 'presignAttachmentUpload',
        security: [...apiKeySecurity],
        parameters: [
          {
            name: 'runId',
            in: 'path',
            required: true,
            schema: { type: 'string' },
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  fileName: {
                    type: 'string',
                    description:
                      'Original file name. Directories are stripped and unsafe characters replaced with `_`.',
                    example: 'trace.zip',
                  },
                  contentType: {
                    type: 'string',
                    description: 'MIME type of the attachment (truncated to 100 characters).',
                    example: 'application/zip',
                  },
                  projectId: {
                    type: 'string',
                    description:
                      'Optional. With a project-scoped key it must match the bound project, otherwise `403`.',
                  },
                },
                required: ['fileName', 'contentType'],
              },
            },
          },
        },
        responses: {
          '200': {
            description: 'Presigned upload URL and storage key.',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/PresignResponse' },
              },
            },
          },
          '400': {
            description: 'Invalid JSON body, or missing `fileName`/`contentType`.',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
          },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { $ref: '#/components/responses/Forbidden' },
        },
      },
    },
    '/api/v1/history': {
      get: {
        tags: ['History'],
        summary: 'Aggregated history data',
        description:
          'Aggregated history payload for the authenticated tenant: recent runs (oldest-first) with per-project durations and step categories, plus flaky, regression, slowest, and per-file summaries.',
        operationId: 'getHistory',
        security: [...apiKeySecurity],
        parameters: [
          {
            name: 'windowSize',
            in: 'query',
            description: 'Number of recent runs to aggregate (max 200).',
            schema: { type: 'integer', minimum: 1, maximum: 200, default: 50 },
          },
          {
            name: 'projectId',
            in: 'query',
            description:
              'Filter aggregation to a single project. Project-scoped keys get `403` on mismatch.',
            schema: { type: 'string' },
          },
          {
            name: 'executionEnvironment',
            in: 'query',
            description: 'Filter by execution environment (e.g. `ci`, `local`).',
            schema: { type: 'string' },
          },
          {
            name: 'testEnvironment',
            in: 'query',
            description: 'Filter by target SUT environment (e.g. `staging`, `prod`).',
            schema: { type: 'string' },
          },
        ],
        responses: {
          '200': {
            description: 'Aggregated history payload.',
            content: {
              'application/json': { schema: { $ref: '#/components/schemas/HistoryResponse' } },
            },
          },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { $ref: '#/components/responses/Forbidden' },
        },
      },
    },
    '/api/v1/projects': {
      get: {
        tags: ['Projects'],
        summary: 'List projects with uploaded runs',
        description:
          'Summary list of projects for the authenticated tenant (or the bound project for project-scoped keys), ordered by most recent run.',
        operationId: 'listProjects',
        security: [...apiKeySecurity],
        responses: {
          '200': {
            description: 'Project summaries.',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ProjectListResponse' },
              },
            },
          },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { $ref: '#/components/responses/Forbidden' },
        },
      },
    },
    '/api/v1/query': {
      post: {
        tags: ['Analytics'],
        summary: 'Execute a read-only SQL query',
        description:
          'Executes a single read-only SELECT or WITH query inside a READ ONLY transaction with a 5000ms statement timeout and bounded row limit.',
        operationId: 'executeQuery',
        security: [...apiKeySecurity],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/QueryRequest' },
            },
          },
        },
        responses: {
          '200': {
            description: 'Query results.',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/QueryResponse' },
              },
            },
          },
          '400': {
            description: 'Invalid SQL, syntax error, or invalid request body.',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/Error' },
              },
            },
          },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { $ref: '#/components/responses/Forbidden' },
          '408': {
            description: 'Query timed out (exceeded 5000ms statement timeout).',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/Error' },
              },
            },
          },
        },
      },
    },
    '/api/v1/schema': {
      get: {
        tags: ['Analytics'],
        summary: 'Introspect public database schema',
        description:
          'Returns public table names, column names, data types, and nullability from information_schema.columns, excluding internal/sensitive tables.',
        operationId: 'getSchema',
        security: [...apiKeySecurity],
        responses: {
          '200': {
            description: 'Public schema tables and columns.',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/SchemaResponse' },
              },
            },
          },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { $ref: '#/components/responses/Forbidden' },
        },
      },
    },
  },
  components: {
    securitySchemes: {
      bearerAuth: {
        type: 'http',
        scheme: 'bearer',
        description: 'API key passed as `Authorization: Bearer <key>`.',
      },
      apiKey: {
        type: 'apiKey',
        in: 'header',
        name: 'X-API-Key',
        description: 'API key passed as the `X-API-Key` header.',
      },
    },
    responses: errorResponses,
    schemas: {
      Error: errorSchema,
      RunIngestRequest: {
        type: 'object',
        description: 'Completed test run payload ingested by test runners.',
        properties: {
          runId: {
            type: 'string',
            description:
              'Unique run identifier. Generate one per execution (e.g. include the start timestamp).',
            example: '2026-11-04T17-00-00__unit-tests',
          },
          runName: { type: 'string', example: 'Unit Tests Run #1' },
          rawTestRunName: {
            type: 'string',
            description:
              'Optional unexpanded template containing `{N}`; the server resolves `{N}` to the next run number for the tenant.',
          },
          executorName: { type: 'string' },
          executorEmail: { type: 'string', format: 'email' },
          projectId: { type: 'string', example: 'core-api' },
          projectName: { type: 'string', example: 'Core API' },
          startedAt: { type: 'string', format: 'date-time' },
          endedAt: { type: 'string', format: 'date-time' },
          runDurationMs: { type: 'integer', minimum: 0 },
          runSequentialDurationMs: { type: 'integer', minimum: 0, nullable: true },
          runTotal: { type: 'integer', minimum: 0 },
          runPassed: { type: 'integer', minimum: 0 },
          runFlaky: { type: 'integer', minimum: 0, default: 0 },
          runFailed: { type: 'integer', minimum: 0 },
          runSkipped: { type: 'integer', minimum: 0 },
          runTimedOut: { type: 'integer', minimum: 0, default: 0 },
          runInterrupted: { type: 'integer', minimum: 0, default: 0 },
          runWorkers: { type: 'integer', minimum: 0, nullable: true },
          runProjects: { type: 'integer', minimum: 0, nullable: true },
          stepAssertions: { type: 'integer', minimum: 0, default: 0 },
          stepActions: { type: 'integer', minimum: 0, default: 0 },
          stepNetwork: { type: 'integer', minimum: 0, default: 0 },
          stepHooks: { type: 'integer', minimum: 0, default: 0 },
          stepWaits: { type: 'integer', minimum: 0, default: 0 },
          stepOthers: { type: 'integer', minimum: 0, default: 0 },
          gitBranch: { type: 'string', example: 'main' },
          gitCommit: { type: 'string', example: 'a1b2c3d' },
          gitCommitFull: { type: 'string', example: 'a1b2c3d4e5f678901234567890abcdef12345678' },
          runner: { type: 'string', example: 'playwright' },
          runnerVersion: { type: 'string', example: '1.65.0' },
          osName: { type: 'string', example: 'Linux' },
          executionEnvironment: {
            type: 'string',
            description: 'Where the run executed (e.g. `ci`, `local`).',
          },
          testEnvironment: {
            type: 'string',
            description: 'Target SUT environment (e.g. `staging`, `prod`).',
          },
          configWarnings: {
            type: 'array',
            description: 'Optional configuration warning strings emitted during the run.',
            items: { type: 'string' },
          },
          systemNotices: {
            type: 'array',
            description: 'Optional non-attachment system notice strings for the run.',
            items: { type: 'string' },
          },
          notices: {
            type: 'array',
            description:
              'Optional structured per-attachment upload notices recorded when uploads are skipped or fail.',
            items: { $ref: '#/components/schemas/AttachmentNotice' },
          },
          testCases: {
            type: 'array',
            description: 'Lightweight test case rows. Empty arrays are treated as absent.',
            items: { $ref: '#/components/schemas/IngestTestCase' },
          },
          attachments: {
            type: 'array',
            description:
              'Attachment metadata rows linking stored objects to test cases. Empty arrays are treated as absent.',
            items: { $ref: '#/components/schemas/IngestAttachment' },
          },
        },
        required: ['runId', 'runName', 'projectId', 'startedAt', 'endedAt'],
      },
      IngestTestCase: {
        type: 'object',
        description: 'Lightweight test case execution metadata.',
        properties: {
          id: {
            type: 'string',
            description:
              'Test case ID. Defaults to `${runId}::${project || "default"}::${file}::${title}`.',
          },
          file: { type: 'string', example: 'auth.spec.ts' },
          suite: { type: 'string', nullable: true },
          title: { type: 'string', example: 'user can log in' },
          project: {
            type: 'string',
            nullable: true,
            description: 'Browser/project variant (e.g. `chromium`).',
          },
          status: {
            type: 'string',
            description:
              'Outcome status (e.g. `passed`, `failed`, `skipped`, `timedOut`, `interrupted`).',
            example: 'passed',
          },
          durationMs: { type: 'integer', minimum: 0 },
          attempts: { type: 'integer', minimum: 1, default: 1 },
          failedAttempts: { type: 'integer', minimum: 0 },
          passedOnRetry: { type: 'integer', minimum: 0 },
          errorMessage: { type: 'string', nullable: true },
          errorLine: { type: 'integer', nullable: true },
          errorFile: { type: 'string', nullable: true },
          tags: { type: 'array', items: { type: 'string' } },
          errorStack: {
            type: 'string',
            nullable: true,
            description: 'Stored as heavy test detail.',
          },
          stepsJson: {
            description: 'Step tree payload (any JSON value). Stored as heavy test detail.',
          },
          failedAttemptsJson: {
            description: 'Failed attempt payloads (any JSON value). Stored as heavy test detail.',
          },
          stdoutJson: {
            description: 'Console stdout payload (any JSON value). Stored as heavy test detail.',
          },
          stderrJson: {
            description: 'Console stderr payload (any JSON value). Stored as heavy test detail.',
          },
        },
        required: ['file', 'title', 'status'],
      },
      IngestAttachment: {
        type: 'object',
        description:
          'Attachment metadata row. `storageKey`/`storageUrl` are preferred aliases of `s3Key`/`s3Url`.',
        properties: {
          testId: {
            type: 'string',
            description:
              'Linked test case ID. Defaults to `${runId}::${project || "default"}::${file}::${title}` when `file` and `title` are present.',
          },
          file: { type: 'string' },
          title: { type: 'string' },
          project: { type: 'string' },
          status: { type: 'string' },
          name: { type: 'string', example: 'login-success.png' },
          contentType: { type: 'string', example: 'image/png' },
          s3Key: { type: 'string', description: 'Object storage key (legacy name).' },
          storageKey: { type: 'string', description: 'Object storage key (preferred).' },
          s3Url: { type: 'string', description: 'Stored public/CDN URL (legacy name).' },
          storageUrl: { type: 'string', description: 'Stored public/CDN URL (preferred).' },
          bodyText: { type: 'string', description: 'Inline text body for text attachments.' },
          sizeBytes: { type: 'integer', minimum: 0 },
        },
        required: ['name'],
      },
      Run: {
        type: 'object',
        description: 'Stored run record (camelCase database row).',
        properties: {
          id: { type: 'string' },
          tenantId: { type: 'string' },
          runName: { type: 'string' },
          rawTestRunName: { type: 'string', nullable: true },
          executorName: { type: 'string', nullable: true },
          executorEmail: { type: 'string', nullable: true },
          projectId: { type: 'string' },
          projectName: { type: 'string' },
          startedAt: { type: 'string', format: 'date-time' },
          endedAt: { type: 'string', format: 'date-time' },
          runDurationMs: { type: 'integer' },
          runSequentialDurationMs: { type: 'integer', nullable: true },
          runTotal: { type: 'integer' },
          runPassed: { type: 'integer' },
          runFlaky: { type: 'integer' },
          runFailed: { type: 'integer' },
          runSkipped: { type: 'integer' },
          runTimedOut: { type: 'integer' },
          runInterrupted: { type: 'integer' },
          runWorkers: { type: 'integer', nullable: true },
          runProjects: { type: 'integer', nullable: true },
          stepAssertions: { type: 'integer' },
          stepActions: { type: 'integer' },
          stepNetwork: { type: 'integer' },
          stepHooks: { type: 'integer' },
          stepWaits: { type: 'integer' },
          stepOthers: { type: 'integer' },
          gitBranch: { type: 'string', nullable: true },
          gitCommit: { type: 'string', nullable: true },
          gitCommitFull: { type: 'string', nullable: true },
          runnerVersion: { type: 'string', nullable: true },
          runner: { type: 'string', nullable: true },
          osName: { type: 'string', nullable: true },
          executionEnvironment: { type: 'string', nullable: true },
          testEnvironment: { type: 'string', nullable: true },
          configWarnings: { type: 'array', nullable: true, items: { type: 'string' } },
          systemNotices: { type: 'array', nullable: true, items: { type: 'string' } },
          createdAt: { type: 'string', format: 'date-time' },
        },
      },
      RunDetail: {
        allOf: [
          { $ref: '#/components/schemas/Run' },
          {
            type: 'object',
            properties: {
              notices: {
                type: 'array',
                nullable: true,
                description: 'Structured attachment upload notices recorded during ingestion.',
                items: { $ref: '#/components/schemas/AttachmentNotice' },
              },
            },
          },
        ],
      },
      AttachmentNotice: {
        type: 'object',
        description: 'Structured notice for a skipped or failed remote attachment upload.',
        properties: {
          severity: { type: 'string', enum: ['warning', 'error'] },
          category: { type: 'string', example: 'size-limit' },
          reason: { type: 'string', example: '500.00 MiB exceeds the 200.00 MiB limit' },
          attachment: {
            type: 'object',
            properties: {
              name: { type: 'string', example: 'trace.zip' },
              sizeBytes: { type: 'integer' },
              testFile: { type: 'string' },
              testTitle: { type: 'string' },
              project: { type: 'string' },
              testId: { type: 'string' },
            },
            required: ['name'],
          },
        },
        required: ['severity', 'category', 'reason', 'attachment'],
      },
      RunListResponse: {
        type: 'object',
        properties: {
          data: { type: 'array', items: { $ref: '#/components/schemas/Run' } },
          pagination: {
            type: 'object',
            properties: {
              page: { type: 'integer' },
              limit: { type: 'integer' },
              total: { type: 'integer' },
              totalPages: { type: 'integer' },
            },
            required: ['page', 'limit', 'total', 'totalPages'],
          },
        },
        required: ['data', 'pagination'],
      },
      TestCase: {
        type: 'object',
        description: 'Lightweight stored test case row.',
        properties: {
          id: { type: 'string' },
          runId: { type: 'string' },
          tenantId: { type: 'string' },
          file: { type: 'string' },
          suite: { type: 'string', nullable: true },
          title: { type: 'string' },
          project: { type: 'string', nullable: true },
          status: { type: 'string' },
          durationMs: { type: 'integer' },
          attempts: { type: 'integer' },
          failedAttempts: { type: 'integer' },
          passedOnRetry: { type: 'integer' },
          errorMessage: { type: 'string', nullable: true },
          errorLine: { type: 'integer', nullable: true },
          errorFile: { type: 'string', nullable: true },
          tags: { type: 'array', items: { type: 'string' } },
          createdAt: { type: 'string', format: 'date-time' },
        },
      },
      Attachment: {
        type: 'object',
        description: 'Stored attachment metadata row.',
        properties: {
          id: { type: 'integer' },
          runId: { type: 'string' },
          tenantId: { type: 'string' },
          testId: { type: 'string', nullable: true },
          testFile: { type: 'string' },
          testTitle: { type: 'string' },
          testStatus: { type: 'string', nullable: true },
          project: { type: 'string', nullable: true },
          name: { type: 'string' },
          contentType: { type: 'string', nullable: true },
          s3Key: { type: 'string' },
          s3Url: { type: 'string', nullable: true },
          bodyText: { type: 'string', nullable: true },
          sizeBytes: { type: 'integer', nullable: true },
          createdAt: { type: 'string', format: 'date-time' },
        },
      },
      RunDetailResponse: {
        type: 'object',
        properties: {
          run: { $ref: '#/components/schemas/RunDetail' },
          testCases: { type: 'array', items: { $ref: '#/components/schemas/TestCase' } },
          attachments: { type: 'array', items: { $ref: '#/components/schemas/Attachment' } },
        },
        required: ['run', 'testCases', 'attachments'],
      },
      TestDetails: {
        type: 'object',
        description: 'Heavy per-test execution detail blob.',
        properties: {
          testId: { type: 'string' },
          errorStack: { type: 'string', nullable: true },
          stepsJson: { description: 'Step tree payload (any JSON value).' },
          failedAttemptsJson: { description: 'Failed attempt payloads (any JSON value).' },
          stdoutJson: { description: 'Console stdout payload (any JSON value).' },
          stderrJson: { description: 'Console stderr payload (any JSON value).' },
          createdAt: { type: 'string', format: 'date-time' },
        },
      },
      TestDetailResponse: {
        type: 'object',
        description: 'Test case plus heavy details and attachments with presigned download URLs.',
        allOf: [
          { $ref: '#/components/schemas/TestCase' },
          {
            type: 'object',
            properties: {
              details: {
                oneOf: [{ $ref: '#/components/schemas/TestDetails' }, { type: 'null' }],
                description: 'Heavy execution details, or `null` when none were ingested.',
              },
              attachments: {
                type: 'array',
                items: {
                  allOf: [
                    { $ref: '#/components/schemas/Attachment' },
                    {
                      type: 'object',
                      properties: {
                        url: {
                          type: 'string',
                          nullable: true,
                          description:
                            'Presigned download URL (or stored URL); `null` when signing fails.',
                        },
                      },
                    },
                  ],
                },
              },
            },
            required: ['details', 'attachments'],
          },
        ],
      },
      PresignResponse: {
        type: 'object',
        properties: {
          uploadUrl: {
            type: 'string',
            format: 'uri',
            description: 'Short-lived presigned PUT URL (or Azure SAS URL).',
          },
          headers: {
            type: 'object',
            description:
              'Extra headers required on the PUT (e.g. `{"x-ms-blob-type": "BlockBlob"}` for Azure).',
            additionalProperties: { type: 'string' },
          },
          s3Key: { type: 'string', description: 'Object storage key (legacy name).' },
          storageKey: { type: 'string', description: 'Object storage key (preferred).' },
          bucket: { type: 'string', description: 'Bucket/container name.' },
          uploadTimeoutMs: {
            type: 'integer',
            minimum: 1,
            description:
              'Optional server-suggested client upload timeout in milliseconds for the PUT request.',
          },
        },
        required: ['uploadUrl', 'headers', 's3Key', 'storageKey', 'bucket'],
      },
      HistoryRun: {
        type: 'object',
        description: 'Aggregated run entry (snake_case, matching the SQLite history store shape).',
        properties: {
          run_id: { type: 'string' },
          run_name: { type: 'string' },
          project_id: { type: 'string' },
          started_at: { type: 'string', format: 'date-time' },
          ended_at: { type: 'string', format: 'date-time' },
          run_duration_ms: { type: 'integer' },
          run_sequential_duration_ms: { type: 'integer', nullable: true },
          run_files: { type: 'integer', description: 'Distinct test file count for the run.' },
          run_total: { type: 'integer' },
          run_passed: { type: 'integer' },
          run_flaky: { type: 'integer' },
          run_failed: { type: 'integer' },
          run_skipped: { type: 'integer' },
          run_timed_out: { type: 'integer' },
          run_interrupted: { type: 'integer' },
          run_workers: { type: 'integer', nullable: true },
          run_projects: { type: 'integer', nullable: true },
          step_assertions: { type: 'integer' },
          step_actions: { type: 'integer' },
          step_network: { type: 'integer' },
          step_hooks: { type: 'integer' },
          step_waits: { type: 'integer' },
          step_others: { type: 'integer' },
          step_categories: {
            type: 'object',
            properties: {
              assertions: { type: 'integer' },
              actions: { type: 'integer' },
              network: { type: 'integer' },
              hooks: { type: 'integer' },
              waits: { type: 'integer' },
              others: { type: 'integer' },
            },
          },
          project_durations: {
            type: 'object',
            description: 'Summed test duration per project variant for the run.',
            additionalProperties: { type: 'integer' },
          },
          pass_rate: {
            type: 'integer',
            nullable: true,
            description: 'Rounded pass rate percentage (capped at 100); `null` when total is 0.',
          },
          git_branch: { type: 'string', nullable: true },
          git_commit: { type: 'string', nullable: true },
          git_commit_full: { type: 'string', nullable: true },
          runner_version: { type: 'string', nullable: true },
          runner: { type: 'string', nullable: true },
          os_name: { type: 'string', nullable: true },
          execution_environment: { type: 'string', nullable: true },
          test_environment: { type: 'string', nullable: true },
          executor_name: { type: 'string', nullable: true },
          executor_email: { type: 'string', nullable: true },
        },
      },
      HistoryFlakyEntry: {
        type: 'object',
        description: 'Test seen in both passed and failed runs within the window.',
        properties: {
          title: { type: 'string' },
          file: { type: 'string' },
          suite: { type: 'string', nullable: true },
          project: { type: 'string', nullable: true },
          total_runs: { type: 'integer' },
          passed_runs: { type: 'integer' },
          failed_runs: { type: 'integer' },
          flaky_runs: { type: 'integer' },
          last_flaky_at: { type: 'string', format: 'date-time', nullable: true },
        },
      },
      HistoryRegressionEntry: {
        type: 'object',
        description: 'Test that failed in its latest run after passing previously.',
        properties: {
          title: { type: 'string' },
          file: { type: 'string' },
          suite: { type: 'string', nullable: true },
          project: { type: 'string', nullable: true },
          regressed_in: { type: 'string', description: 'Run name where the regression appeared.' },
          regressed_at: { type: 'string', format: 'date-time' },
          last_run_at: { type: 'string', format: 'date-time' },
          last_status: { type: 'string' },
        },
      },
      HistorySlowestEntry: {
        type: 'object',
        description: 'Slowest tests by average duration within the window.',
        properties: {
          title: { type: 'string' },
          file: { type: 'string' },
          suite: { type: 'string', nullable: true },
          project: { type: 'string', nullable: true },
          runs: { type: 'integer' },
          avg_duration_ms: { type: 'integer' },
          max_duration_ms: { type: 'integer' },
          last_duration_ms: { type: 'integer', nullable: true },
          last_run_at: { type: 'string', format: 'date-time', nullable: true },
          last_run_status: { type: 'string', nullable: true },
        },
      },
      HistoryFileEntry: {
        type: 'object',
        description: 'Per-file aggregation within the window.',
        properties: {
          file: { type: 'string' },
          run_count: { type: 'integer' },
          test_count: { type: 'integer' },
          fail_count: { type: 'integer' },
          avg_duration_ms: { type: 'integer' },
        },
      },
      HistoryResponse: {
        type: 'object',
        properties: {
          schemaVersion: { type: 'integer', example: 1 },
          windowSize: { type: 'integer' },
          runs: {
            type: 'array',
            items: { $ref: '#/components/schemas/HistoryRun' },
            description: 'Oldest-first.',
          },
          flaky: { type: 'array', items: { $ref: '#/components/schemas/HistoryFlakyEntry' } },
          regressions: {
            type: 'array',
            items: { $ref: '#/components/schemas/HistoryRegressionEntry' },
          },
          slowest: { type: 'array', items: { $ref: '#/components/schemas/HistorySlowestEntry' } },
          files: { type: 'array', items: { $ref: '#/components/schemas/HistoryFileEntry' } },
        },
        required: [
          'schemaVersion',
          'windowSize',
          'runs',
          'flaky',
          'regressions',
          'slowest',
          'files',
        ],
      },
      ProjectSummary: {
        type: 'object',
        properties: {
          projectId: { type: 'string' },
          projectName: { type: 'string' },
          runCount: { type: 'integer' },
          lastRunAt: { type: 'string', format: 'date-time' },
          lastRunStatus: {
            type: 'string',
            enum: ['failed', 'passed', 'skipped'],
            description: 'Derived status of the most recent run.',
          },
        },
        required: ['projectId', 'projectName', 'runCount', 'lastRunAt', 'lastRunStatus'],
      },
      ProjectListResponse: {
        type: 'object',
        properties: {
          data: { type: 'array', items: { $ref: '#/components/schemas/ProjectSummary' } },
        },
        required: ['data'],
      },
      QueryRequest: {
        type: 'object',
        properties: {
          sql: {
            type: 'string',
            description: 'Single read-only SELECT or WITH SQL statement.',
          },
          limit: {
            type: 'integer',
            minimum: 1,
            maximum: 500,
            default: 100,
            description: 'Maximum number of rows to return (default 100, max 500).',
          },
        },
        required: ['sql'],
      },
      QueryResponse: {
        type: 'object',
        properties: {
          columns: {
            type: 'array',
            items: { type: 'string' },
          },
          rows: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: true,
            },
          },
          rowCount: { type: 'integer' },
          truncated: { type: 'boolean' },
        },
        required: ['columns', 'rows', 'rowCount', 'truncated'],
      },
      SchemaColumn: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          type: { type: 'string' },
          nullable: { type: 'boolean' },
        },
        required: ['name', 'type', 'nullable'],
      },
      SchemaTable: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          columns: {
            type: 'array',
            items: { $ref: '#/components/schemas/SchemaColumn' },
          },
        },
        required: ['name', 'columns'],
      },
      SchemaResponse: {
        type: 'object',
        properties: {
          tables: {
            type: 'array',
            items: { $ref: '#/components/schemas/SchemaTable' },
          },
        },
        required: ['tables'],
      },
    },
  },
} as const;
