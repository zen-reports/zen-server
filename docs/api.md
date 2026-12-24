# `@zen-reports/zen-server` - Backend SaaS Ingestion & Reporting Service

> Standalone Repository: [`zen-reports/zen-server`](https://github.com/zen-reports/zen-server) · License: **FSL-1.1-MIT** · Stack: Hono + Drizzle + Node
> Consumed by: `zen-reporter-playwright` (remote mode), `zen-reporter-vitest` (remote mode), `zen-ui` (remote mode)

> **Restrictive License Notice (FSL-1.1-MIT)**:
> Unlike the core Zen Reporter packages (`@zen-reports/zen-core`, `@zen-reports/zen-cli`, `@zen-reports/zen-ui`, `@zen-reports/zen-reporter-playwright`, and `@zen-reports/zen-reporter-vitest`), which are licensed under the permissive **MIT License**, `@zen-reports/zen-server` is licensed under the **Functional Source License, Version 1.1, MIT Future License ([FSL-1.1-MIT](../LICENSE))**.
>
> Under this license:
>
> - **Permitted Purposes**: Internal company/enterprise use, testing infrastructure, non-commercial education, and non-commercial research.
> - **Competing Use Restriction**: You may **not** make the Software available to others in any commercial product or service that competes with, substitutes for, or offers substantially similar functionality as `@zen-reports/zen-server`.
> - **Change Date**: Two years after each release date, that version converts automatically to the standard MIT License.
>
> `@zen-reports/zen-server` is maintained in a **separate repository** and is completely optional. Zen Reporter functions fully standalone with local SQLite storage (`history.db`) without requiring `zen-server`.

The Zen Reporter backend server provides an optional multi-tenant ingestion, reporting, and asset management service for cross-run history persistence in CI/CD pipelines and hosted team dashboards.

---

## Contents

- [Authentication](#authentication)
- [OpenAPI & Swagger UI](#openapi--swagger-ui)
- [REST API Reference](#rest-api-reference)
  - [1. Health Check](#1-health-check)
  - [2. Ingestion & Runs](#2-ingestion--runs)
  - [3. Lazy-Loaded Test Details](#3-lazy-loaded-test-details)
  - [4. Presigned Attachment Uploads (Multi-Cloud)](#4-presigned-attachment-uploads-multi-cloud)
  - [5. Execute Read-Only SQL Query](#5-execute-read-only-sql-query)
  - [6. Introspect Database Schema](#6-introspect-database-schema)

## Authentication

All routes under `/api/v1/` require an API key passed in either of the following headers:

- `Authorization: Bearer <API_KEY>`
- `X-API-Key: <API_KEY>`

Requests with missing or invalid keys return `401 Unauthorized` or `403 Forbidden`. The tenant context (and optional project scope) is automatically derived from the API key:

- **Org-wide keys** (`projectId` unset) are always **read-only** (`GET` endpoints only across all projects in the tenant, optionally filtered via `?projectId=...`).
- **Project-scoped keys** (`projectId` set) are restricted to that single project (read/write by default, or read-only with `--read-only`).
- **Read-only keys** can access `GET` endpoints only; `POST` requests return `403 Forbidden`.

For recommended key layouts per deployment shape (single or multiple tenants, one or many projects, fresh install), see [Tenants & Keys](tenants-and-keys.md).

---

## OpenAPI & Swagger UI

The server exposes its API contract as an OpenAPI 3.0.3 document:

- **`GET /openapi.json`** - the machine-readable spec (public, like `/health`).
- **`GET /docs`** - interactive Swagger UI rendered from that spec (Swagger UI assets load from a CDN, so the server ships no extra dependencies).

Both routes are unauthenticated and document every endpoint below, including request/response schemas, query parameters, and the two API key security schemes (`Authorization: Bearer` and `X-API-Key`).

The spec lives in `src/openapi.ts` and is served directly by the app. A static copy for external tooling (Postman imports, client generation) is generated with:

```bash
npm run openapi:export   # writes docs/openapi.json from src/openapi.ts
```

Re-run the export after editing the spec so `docs/openapi.json` stays in sync.

---

## REST API Reference

### 1. Health Check

#### `GET /health`

Public health status check. Does not require authentication.

**Response (`200 OK`)**:

```json
{
  "status": "ok",
  "timestamp": "2026-11-04T16:46:01.715Z"
}
```

---

### 2. Ingestion & Runs

#### `POST /api/v1/runs`

Ingests a completed test execution run, test cases, and attachment records. Re-ingesting an existing `runId` owned by the same tenant updates the run record and replaces its attachment rows idempotently; attempting to ingest a `runId` owned by another tenant returns `409 Conflict`.

> **Note on `runId` values:** clients should generate a unique `runId` per execution (e.g. include the start timestamp). A hard-coded `runId` reused across executions does not create a new run - each new upload overwrites the previous run's record and attachments, leaving only the latest. See the `runId` resolution notes in the zen-reporter configuration docs.

> **Note**: Test case IDs are structured as `${runId}::${project || 'default'}::${file}::${title}`. Attachments include the `project` identifier alongside `file` and `title` to uniquely link to multi-browser/multi-project test runs without collision.

**Headers**:

- `Authorization: Bearer <API_KEY>`
- `Content-Type: application/json`

**Request Body**:

```json
{
  "runId": "2026-11-04T17-00-00__unit-tests",
  "runName": "Unit Tests Run #1",
  "projectId": "core-api",
  "projectName": "Core API",
  "startedAt": "2026-11-04T17:00:00.000Z",
  "endedAt": "2026-11-04T17:01:30.000Z",
  "runDurationMs": 90000,
  "runSequentialDurationMs": 115000,
  "runTotal": 10,
  "runPassed": 9,
  "runFailed": 1,
  "runSkipped": 0,
  "runTimedOut": 0,
  "runInterrupted": 0,
  "runWorkers": 4,
  "runProjects": 1,
  "stepAssertions": 42,
  "stepActions": 18,
  "gitBranch": "main",
  "gitCommit": "a1b2c3d",
  "gitCommitFull": "a1b2c3d4e5f678901234567890abcdef12345678",
  "runner": "playwright",
  "runnerVersion": "1.65.0",
  "osName": "Linux",
  "executionEnvironment": "ci",
  "testEnvironment": "staging",
  "configWarnings": ["Unknown configuration key \"tme\"."],
  "systemNotices": ["info:Database vacuum completed."],
  "notices": [
    {
      "severity": "warning",
      "category": "size-limit",
      "reason": "500.00 MiB exceeds the 200.00 MiB maxAttachmentSizeBytes limit",
      "attachment": {
        "name": "screenshot.png",
        "sizeBytes": 524288000,
        "testFile": "auth.spec.ts",
        "testTitle": "user can log in",
        "project": "chromium",
        "testId": "2026-11-04T17-00-00__unit-tests::chromium::auth.spec.ts::user can log in"
      }
    }
  ],
  "testCases": [
    {
      "id": "2026-11-04T17-00-00__unit-tests::chromium::auth.spec.ts::user can log in",
      "file": "auth.spec.ts",
      "suite": "Authentication Suite",
      "title": "user can log in",
      "project": "chromium",
      "status": "passed",
      "durationMs": 1250,
      "attempts": 1,
      "failedAttempts": 0,
      "passedOnRetry": 0,
      "tags": ["smoke", "auth"],
      "stepsJson": [{ "title": "navigate to /login", "duration": 300 }],
      "stdoutJson": ["Redirected to dashboard"]
    }
  ],
  "attachments": [
    {
      "file": "auth.spec.ts",
      "title": "user can log in",
      "project": "chromium",
      "status": "passed",
      "name": "login-success.png",
      "contentType": "image/png",
      "s3Key": "default-tenant/2026-11-04T17-00-00__unit-tests/1234-login-success.png",
      "sizeBytes": 54200
    }
  ]
}
```

**Response (`201 Created`)**:

```json
{
  "success": true,
  "runId": "2026-11-04T17-00-00__unit-tests",
  "runName": "Unit Tests Run #1"
}
```

**Error Responses**:

- `400 Bad Request`: Invalid JSON body, missing required fields (`runId`, `runName`, `projectId`, `startedAt`, `endedAt`), invalid timestamps, non-array `testCases`/`attachments`, or malformed `configWarnings`/`systemNotices`/`notices` entries.
  - `configWarnings` and `systemNotices`: optional string arrays (max `100` entries, max `1000` characters per entry).
  - `notices`: optional array (max `1000` entries) of objects with `severity` (`"warning"` or `"error"`), non-empty `category` string (max `256` chars; forward-compatible), non-empty `reason` (max `1000` chars), and `attachment` object with non-empty `name` (max `256` chars) plus optional non-negative integer `sizeBytes` and linkage strings (`testFile`, `testTitle`, `project`, `testId`).
- `403 Forbidden`: `projectId` does not match the authenticated project-scoped API key.
- `409 Conflict`: `runId` already exists for a different tenant.

---

#### `GET /api/v1/runs`

Returns a paginated list of test runs belonging to the tenant (and scoped project, if using a project-scoped API key). To keep list responses lean, the `notices` column is excluded from items returned by this endpoint; fetch `GET /api/v1/runs/:runId` for the full `notices` array.

**Query Parameters**:

- `page` (number, default: `1`)
- `limit` (number, default: `20`, max: `100`)
- `projectId` (string, optional) - Filter runs by project. Org-wide keys can filter to any project; project-scoped keys always filter by their bound project and return `403 Forbidden` if a different `projectId` is requested.
- `executionEnvironment` (string, optional) - Filter runs by execution environment (e.g. `ci`, `local`).
- `testEnvironment` (string, optional) - Filter runs by target SUT environment (e.g. `staging`, `prod`).

**Response (`200 OK`)**:

```json
{
  "data": [
    {
      "id": "2026-11-04T17-00-00__unit-tests",
      "tenantId": "default-tenant",
      "runName": "Unit Tests Run #1",
      "projectId": "core-api",
      "projectName": "Core API",
      "startedAt": "2026-11-04T17:00:00.000Z",
      "endedAt": "2026-11-04T17:01:30.000Z",
      "runDurationMs": 90000,
      "runTotal": 10,
      "runPassed": 9,
      "runFailed": 1,
      "runSkipped": 0,
      "gitBranch": "main",
      "gitCommit": "a1b2c3d",
      "runner": "playwright",
      "runnerVersion": "1.65.0"
    }
  ],
  "pagination": {
    "page": 1,
    "limit": 20,
    "total": 1,
    "totalPages": 1
  }
}
```

---

#### `GET /api/v1/runs/:runId`

Retrieves run summary metrics (including `configWarnings`, `systemNotices`, and structured attachment `notices`), lightweight test cases, and attachment records for a specific run.

**Response (`200 OK`)**:

```json
{
  "run": { ... },
  "testCases": [
    {
      "id": "2026-11-04T17-00-00__unit-tests::auth.spec.ts::user can log in",
      "file": "auth.spec.ts",
      "title": "user can log in",
      "status": "passed",
      "durationMs": 1250
    }
  ],
  "attachments": [ ... ]
}
```

---

#### `GET /api/v1/history`

Returns an aggregated `HistoryData` payload for the authenticated tenant, including recent runs (ordered oldest-first) with `project_id`, `runner`, `runner_version`, `project_durations`, and `step_categories`, plus `flaky`, `regressions`, `slowest`, and `files` summaries.

**Query Parameters**:

- `windowSize` (number, default: `50`, max: `200`)
- `projectId` (string, optional) - Filter history aggregation to a single project (enforced to match for project-scoped API keys; returns `403 Forbidden` on mismatch).
- `executionEnvironment` (string, optional) - Filter history aggregation by execution environment (e.g. `ci`, `local`).
- `testEnvironment` (string, optional) - Filter history aggregation by target SUT environment (e.g. `staging`, `prod`).

**Response (`200 OK`)**:

```json
{
  "schemaVersion": 1,
  "windowSize": 50,
  "runs": [
    {
      "run_id": "2026-11-04T17-00-00__unit-tests",
      "run_name": "Unit Tests Run #1",
      "project_id": "core-api",
      "started_at": "2026-11-04T17:00:00.000Z",
      "ended_at": "2026-11-04T17:01:30.000Z",
      "run_duration_ms": 90000,
      "run_files": 12,
      "run_total": 10,
      "run_passed": 9,
      "run_flaky": 0,
      "run_failed": 1,
      "run_skipped": 0,
      "run_timed_out": 0,
      "run_interrupted": 0,
      "pass_rate": 90,
      "runner": "playwright",
      "runner_version": "1.65.0",
      "os_name": "Linux"
    }
  ],
  "flaky": [],
  "regressions": [],
  "slowest": [],
  "files": []
}
```

---

#### `GET /api/v1/projects`

Returns a summary list of projects with uploaded runs for the authenticated tenant (or the bound project when using a project-scoped API key), ordered by most recent run.

**Response (`200 OK`)**:

```json
{
  "data": [
    {
      "projectId": "core-api",
      "projectName": "Core API",
      "runCount": 14,
      "lastRunAt": "2026-11-04T17:00:00.000Z",
      "lastRunStatus": "failed"
    }
  ]
}
```

---

### 3. Lazy-Loaded Test Details

#### `GET /api/v1/runs/:runId/tests/:testId`

Fetches heavy execution details (detailed steps, console stdout/stderr, stack traces, and presigned attachment URLs) for a single test case.

**Response (`200 OK`)**:

```json
{
  "id": "2026-11-04T17-00-00__unit-tests::chromium::auth.spec.ts::user can log in",
  "runId": "2026-11-04T17-00-00__unit-tests",
  "file": "auth.spec.ts",
  "title": "user can log in",
  "status": "passed",
  "durationMs": 1250,
  "details": {
    "testId": "2026-11-04T17-00-00__unit-tests::chromium::auth.spec.ts::user can log in",
    "errorStack": null,
    "stepsJson": [{ "title": "navigate to /login", "duration": 300 }],
    "stdoutJson": ["Redirected to dashboard"],
    "stderrJson": null
  },
  "attachments": [
    {
      "name": "login-success.png",
      "contentType": "image/png",
      "s3Key": "default-tenant/2026-11-04T17-00-00__unit-tests/1234-login-success.png",
      "url": "http://localhost:9090/zen-reports/default-tenant/..."
    }
  ]
}
```

---

### 4. Presigned Attachment Uploads (Multi-Cloud)

#### `POST /api/v1/runs/:runId/attachments/presign`

Requests a short-lived presigned PUT URL (or Azure SAS URL) allowing clients to upload binary attachments directly to S3, Google Cloud Storage, or Azure Blob Storage without routing massive file payloads through the API application server.

**Request Body**:

```json
{
  "fileName": "trace.zip",
  "contentType": "application/zip",
  "projectId": "core-api"
}
```

_(Note: `projectId` is optional; when provided with a project-scoped API key, it must match the key's bound project or `403 Forbidden` is returned.)_

**Response (`200 OK`)**:

```json
{
  "uploadUrl": "http://localhost:9090/zen-reports/default-tenant/2026-11-04T17-00-00__unit-tests/1793810797701-trace.zip?X-Amz-...",
  "headers": {},
  "s3Key": "default-tenant/2026-11-04T17-00-00__unit-tests/1793810797701-trace.zip",
  "storageKey": "default-tenant/2026-11-04T17-00-00__unit-tests/1793810797701-trace.zip",
  "bucket": "zen-reports",
  "uploadTimeoutMs": 300000
}
```

_(Note: For Azure Blob Storage, `headers` will include `{"x-ms-blob-type": "BlockBlob"}` which `RemoteHistoryStore` automatically transmits. `uploadTimeoutMs` is an optional client upload timeout hint in milliseconds used when a client omits its own override.)_

The client then executes a direct HTTP PUT:

```bash
curl -X PUT -T trace.zip -H "Content-Type: application/zip" "$uploadUrl"
```

---

### 5. Execute Read-Only SQL Query

```http
POST /api/v1/query
```

Executes a single read-only `SELECT` or `WITH` SQL query against the PostgreSQL database inside a `BEGIN READ ONLY` transaction with a `5000ms` statement timeout, a bounded row limit, and PostgreSQL Row-Level Security (RLS) scoped to the authenticated tenant (and `scopedProjectId` for project-scoped keys). Read-only API keys are permitted on this endpoint.

**Request Body**:

```json
{
  "sql": "SELECT project_id, COUNT(*) AS run_count FROM runs GROUP BY project_id",
  "limit": 100
}
```

- `sql` (`string`, required): Single `SELECT` or `WITH` statement. Multi-statement queries (containing `;` outside string literals/comments), non-read-only statements, and queries referencing restricted tables (`api_keys`, `tenants`) are rejected with `400 Bad Request`.
- `limit` (`integer`, optional): Maximum number of rows to return. Defaults to `100`, maximum `500`.

**Response (`200 OK`)**:

```json
{
  "columns": ["project_id", "run_count"],
  "rows": [{ "project_id": "core-api", "run_count": "12" }],
  "rowCount": 1,
  "truncated": false
}
```

- **Errors**: `400 Bad Request` on invalid SQL or syntax errors, `408 Request Timeout` when execution exceeds `5000ms`, `401 Unauthorized` / `403 Forbidden` on auth failures.

---

### 6. Introspect Database Schema

```http
GET /api/v1/schema
```

Returns public table names, column names, data types, and nullability from `information_schema.columns`, excluding internal/sensitive tables (`api_keys`, `tenants`). Results are cached in-memory for 5 minutes.

**Response (`200 OK`)**:

```json
{
  "tables": [
    {
      "name": "runs",
      "columns": [
        { "name": "id", "type": "text", "nullable": false },
        { "name": "project_id", "type": "text", "nullable": false }
      ]
    }
  ]
}
```
