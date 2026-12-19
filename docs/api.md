# `@zen-reports/zen-server` — Backend SaaS Ingestion & Reporting Service

> Standalone Repository: [`zen-reports/zen-server`](https://github.com/zen-reports/zen-server) · License: **FSL-1.1-MIT** · Stack: Hono + Drizzle + Node
> Consumed by: `zen-reporter-playwright` (remote mode), `zen-reporter-vitest` (remote mode), `zen-ui` (remote mode)

> **Restrictive License Notice (FSL-1.1-MIT)**:
> Unlike the core Zen Reporter packages (`@zen-reports/zen-core`, `@zen-reports/zen-cli`, `@zen-reports/zen-ui`, `@zen-reports/zen-reporter-playwright`, and `@zen-reports/zen-reporter-vitest`), which are licensed under the permissive **MIT License**, `@zen-reports/zen-server` is licensed under the **Functional Source License, Version 1.1, MIT Future License ([FSL-1.1-MIT](LICENSE))**.
>
> Under this license:
>
> - **Permitted Purposes**: Internal company/enterprise use, testing infrastructure, non-commercial education, and non-commercial research.
> - **Competing Use Restriction**: You may **not** make the Software available to others in any commercial product or service that competes with, substitutes for, or offers substantially similar functionality as `@zen-reports/zen-server`.
> - **Change Date**: Two years after each release date, that version converts automatically to the standard MIT License.
>
> `@zen-reports/zen-server` is maintained in a **separate repository** and is completely optional. Zen Reporter functions fully standalone with local SQLite storage (`history.db`) without requiring `zen-server`.

The Zen Reporter backend server provides an optional multi-tenant ingestion, reporting,
and asset management service for cross-run history persistence in CI/CD
pipelines and hosted team dashboards.

---

## Architecture & Tech Stack

- **HTTP Framework**: [Hono](https://hono.dev/) with `@hono/node-server`
- **Database & ORM**: PostgreSQL with [Drizzle ORM](https://orm.drizzle.team/)
- **Multi-Cloud Object Storage**: Pluggable blob storage supporting:
  - **AWS S3** / S3-compatible providers (Cloudflare R2, MinIO, Adobe S3Mock, Wasabi)
  - **Google Cloud Storage (GCS)** via `@google-cloud/storage`
  - **Microsoft Azure Blob Storage** via `@azure/storage-blob`
- **Authentication**: Multi-tenant API Keys with SHA-256 key hashing

```mermaid
flowchart LR
    subgraph Clients["Clients"]
        A["Test Runner (RemoteHistoryStore)"]
        B["Browser Dashboard (zen-ui)"]
    end

    subgraph Server["zen-server (Standalone Hono Service)"]
        C["Auth Middleware"]
        D["Ingestion & Run Routes"]
        E["Storage Service (S3 / GCS / Azure Provider)"]
    end

    subgraph Storage["Infrastructure"]
        F[("PostgreSQL")]
        G[("Object Storage Bucket / Container")]
    end

    A -- "POST /api/v1/runs" --> C
    A -- "POST /attachments/presign" --> C
    B -- "GET /api/v1/runs/:runId/tests/:testId" --> C
    C --> D
    D --> F
    D --> E
    E -- Presigned URLs / SAS --> G
    A -- Direct PUT (traces/screenshots) --> G
```

---

## Source Layout (in zen-server Repository)

```text
zen-server/
├── drizzle.config.ts
├── LICENSE                    # FSL-1.1-MIT License
├── src/
│   ├── index.ts               # Hono app bootstrap, middleware & route mounting
│   ├── types.ts               # Route/service type definitions
│   ├── routes/
│   │   ├── docs.ts            # OpenAPI spec (/openapi.json) & Swagger UI (/docs)
│   │   ├── history.ts         # Aggregated /api/v1/history endpoint
│   │   └── runs.ts            # Ingestion, run listing, lazy test details & presign endpoints
│   ├── openapi.ts             # OpenAPI 3.0.3 specification (source of truth)
│   ├── services/
│   │   ├── auth.ts            # Multi-tenant API key auth (SHA-256 hashing)
│   │   └── storage.ts         # S3 / GCS / Azure storage provider abstraction
│   └── db/
│       ├── index.ts           # PostgreSQL connection (Drizzle)
│       ├── schema.ts          # Table definitions (runs, test cases, attachments)
│       └── migrations/        # Generated Drizzle migrations
└── tsconfig.json
```

---

## Environment Variables & Configuration

The server reads configuration from environment variables or standard defaults:

### Common Settings

| Variable           | Description                                                                                 | Default       |
| :----------------- | :------------------------------------------------------------------------------------------ | :------------ |
| `PORT`             | HTTP port the server listens on                                                             | `3000`        |
| `DATABASE_URL`     | PostgreSQL connection string (required)                                                     | `—`           |
| `STORAGE_PROVIDER` | Cloud storage driver (`s3`, `gcp`, `azure`)                                                 | `s3`          |
| `NODE_ENV`         | Set to `production` for production behavior (skips dev seeding; requires an active API key) | `development` |

### Logging Settings

| Variable             | Description                                                                               | Default                        |
| :------------------- | :---------------------------------------------------------------------------------------- | :----------------------------- |
| `LOG_LEVEL`          | Log level (`trace`, `debug`, `info`, `warn`, `error`, `fatal`, `silent`)                  | `debug` (`info` in production) |
| `LOG_DIR`            | Directory for daily-rotated log files; when unset, logs go to stdout                      | _unset (stdout)_               |
| `LOG_RETENTION_DAYS` | Number of days of rotated log files to keep; `0` disables pruning                         | `30`                           |
| `LOG_REQUESTS`       | Set to `false` to suppress per-request access lines                                       | `true`                         |
| `LOG_PRETTY`         | Force human-readable stdout output (`true`/`false`); auto-detected (TTY + non-production) | auto                           |

Logs are structured JSON lines; by default they go to stdout, and setting `LOG_DIR` switches to daily-rotated files. Access lines record method, path, status, and duration, with health probes (`/health`) excluded. Unhandled errors are logged with stack traces and answered with a generic `500` response. Rotated files older than `LOG_RETENTION_DAYS` are pruned on each daily rotation. Startup verifies that `LOG_DIR` can be created and is writable; if it cannot, the server aborts with a clear error instead of starting with an unusable log directory.

### AWS S3 / S3-Compatible Settings (`STORAGE_PROVIDER=s3`)

| Variable                | Description                                                 | Default                                      |
| :---------------------- | :---------------------------------------------------------- | :------------------------------------------- |
| `S3_ENDPOINT`           | Custom endpoint for S3-compatible storage (MinIO, R2, Ceph) | _Optional (uses AWS S3 endpoint if omitted)_ |
| `S3_BUCKET`             | S3 bucket name for test attachments                         | `zen-reports`                                |
| `AWS_REGION`            | AWS region                                                  | `us-east-1`                                  |
| `AWS_ACCESS_KEY_ID`     | Storage access key                                          | _Uses AWS SDK credential chain if omitted_   |
| `AWS_SECRET_ACCESS_KEY` | Storage secret access key                                   | _Uses AWS SDK credential chain if omitted_   |

### Google Cloud Storage Settings (`STORAGE_PROVIDER=gcp`)

| Variable                         | Description                                             | Default                                           |
| :------------------------------- | :------------------------------------------------------ | :------------------------------------------------ |
| `GCS_BUCKET`                     | GCS bucket name                                         | `zen-reports`                                     |
| `GCP_PROJECT_ID`                 | Google Cloud project ID                                 | _Optional if defined in service account_          |
| `GOOGLE_APPLICATION_CREDENTIALS` | Path to service account JSON file                       | _Uses Application Default Credentials if omitted_ |
| `STORAGE_EMULATOR_HOST`          | Custom emulator endpoint (e.g. `http://localhost:4443`) | _Optional (uses real GCS if omitted)_             |

### Azure Blob Storage Settings (`STORAGE_PROVIDER=azure`)

| Variable                          | Description                  | Default                                    |
| :-------------------------------- | :--------------------------- | :----------------------------------------- |
| `AZURE_STORAGE_CONTAINER`         | Azure Blob container name    | `zen-reports`                              |
| `AZURE_STORAGE_ACCOUNT_NAME`      | Storage account name         | _Required unless connection string is set_ |
| `AZURE_STORAGE_ACCOUNT_KEY`       | Storage account base64 key   | _Required unless connection string is set_ |
| `AZURE_STORAGE_CONNECTION_STRING` | Full Azure connection string | _Optional alternative to account name/key_ |

---

## Running zen-server

Clone and run from the dedicated [`zen-server`](https://github.com/zen-reports/zen-server) repository:

On startup the server validates its configuration and dependencies before serving: it requires `DATABASE_URL`, verifies the database is reachable, confirms the storage backend is usable (creating the bucket/container if missing), and — in production — checks that at least one active API key exists. Transient connection failures are retried a few times with a short delay between attempts, while permanent failures (bad credentials, a missing database) fail immediately; each attempt is bounded by a timeout. If any check fails, it prints a clear per-service error and exits instead of starting in a broken state.

### 1. Database Migrations

Apply database schemas and migrations via Drizzle Kit:

```bash
npm run db:migrate
# or
npx drizzle-kit migrate
```

### 2. Development Mode

Start the server with live file watching via `tsx`:

```bash
npm run dev
```

### 3. Production Build & Start

```bash
npm run build
npm start
```

`npm start` loads `.env` when it exists (real environment variables take precedence). Deployed servers receive configuration from the platform environment instead.

### 4. Tenant & Key Management CLI

Custom tenants and API keys are provisioned directly against the database — no running server required. The CLI ships as the package's `zs` binary: install the package and run `zs tenant` / `zs key` anywhere, or use `npm run tenant` / `npm run key` inside this repository (equivalent, no install needed). The CLI uses the same `DATABASE_URL` as the server, so point it at whichever environment you are provisioning:

```bash
# Create a tenant (id defaults to a slug of the name) with an org-wide API key
zs tenant create "Acme Inc"

# Explicit tenant id, key name, and a self-supplied plaintext key
zs tenant create "Acme Inc" --id acme --key-name ci --key "your-plaintext-key"

# Supply the key from an environment variable instead (preferred over --key)
zs tenant create "Acme Inc" --key-env ZEN_TENANT_KEY

# Create an additional org-wide (always read-only) or project-scoped API key for an existing tenant
zs key create --tenant acme --name "Admin Dashboard (Read-Only)"
zs key create --tenant acme --project my-e2e-project --name "E2E CI Key"
zs key create --tenant acme --project my-e2e-project --read-only --name "Viewer Key"

# List tenants or keys (optionally filter by tenant or project)
zs tenant list
zs key list --tenant acme
zs key list --tenant acme --project my-e2e-project

# Revoke an API key by its key id
zs key revoke <keyId>
zs tenant revoke <keyId>
```

The plaintext key (generated or supplied) is printed exactly once and is stored only as its SHA-256 hash. Prefer generated keys or `--key-env` over `--key`: command-line values are visible in process listings and shell history, and self-supplied keys should be long and random. Note that seeding the default dev tenant and provisioning custom tenants are independent: the CLI works alongside the bootstrap and does not replace any tenant or key.

### 5. Deploying from the npm package

The package ships a compiled CLI (`zs`) and server, so consumers do not need a checkout of this repository:

```bash
# Global install
npm i -g @zen-reports/zen-server
zs                 # start the server (same as `zs serve`)
zs migrate         # apply migrations before the first start
zs tenant list     # provision / manage tenants

# Or per-invocation
npx @zen-reports/zen-server tenant list
```

The repository includes a multi-stage `Dockerfile` (TypeScript compiles in the build stage; only production dependencies ship in the final stage):

```bash
docker build -t zen-server .
docker run --rm -p 3000:3000 \
  -e DATABASE_URL=postgres://user:pass@db.internal:5432/zen \
  -e STORAGE_PROVIDER=azure \
  -e AZURE_STORAGE_CONNECTION_STRING="..." \
  zen-server
```

The image's entrypoint is `zs`, so `docker run` with no arguments starts the server (`zs serve`), and CLI arguments append: `docker run --rm -e DATABASE_URL=... zen-server tenant create "Acme Inc"`.

Two deployment notes:

- The image ships with `NODE_ENV=production` baked in, so the default development tenant bootstrap is **skipped** — run `docker run ... zen-server migrate` and `... zen-server tenant create "Name"` explicitly (override with `-e NODE_ENV=development` if you want the dev tenant inside the container).
- `DATABASE_URL` is required — the server refuses to start without it. Note that `localhost` _inside the container_ refers to the container itself, so always pass an explicit `-e DATABASE_URL` pointing at your database.

To publish: push a git tag like `v1.0.0` — the GitHub Actions workflow (`.github/workflows/docker.yml`) builds the image and pushes it to `ghcr.io/zen-reports/zen-server:1.0.0` (plus a `1.0` minor tag). Pull it with `docker pull ghcr.io/zen-reports/zen-server:1.0.0`.

Configure `DATABASE_URL`, `STORAGE_PROVIDER` (plus the provider's credentials), `PORT`, optionally `STORAGE_CORS_ORIGINS` (comma-separated origins for bucket/container `GET`/`HEAD`/`PUT` CORS; defaults to `*` outside production), and — in production — `ZEN_DEV_API_KEY` through the deployment environment. Provisioning is done before or alongside the first start via `zs migrate` and `zs tenant create ...`.

Upon startup (when `NODE_ENV` is not `production`), the server automatically bootstraps a default development tenant:

- **Tenant ID**: `default-tenant`
- **Default Project ID**: `default-project` (override with `ZEN_DEV_PROJECT_ID`)
- **Development Project API Key (scoped to `default-project`)**: `zr_live_dev_api_key_12345` (override with `ZEN_DEV_API_KEY`)
- **Development Org Admin Key (org-wide, read-only)**: `zr_live_dev_admin_key_12345` (override with `ZEN_DEV_ADMIN_API_KEY`)
- **Storage bucket/container**: Initializes the configured bucket/container if not already present.

---

## Authentication

All routes under `/api/v1/` require an API key passed in either of the following headers:

- `Authorization: Bearer <API_KEY>`
- `X-API-Key: <API_KEY>`

Requests with missing or invalid keys return `401 Unauthorized` or `403 Forbidden`. The tenant context (and optional project scope) is automatically derived from the API key:

- **Org-wide keys** (`projectId` unset) are always **read-only** (`GET` endpoints only across all projects in the tenant, optionally filtered via `?projectId=...`).
- **Project-scoped keys** (`projectId` set) are restricted to that single project (read/write by default, or read-only with `--read-only`).
- **Read-only keys** can access `GET` endpoints only; `POST` requests return `403 Forbidden`.

---

## OpenAPI & Swagger UI

The server exposes its API contract as an OpenAPI 3.0.3 document:

- **`GET /openapi.json`** — the machine-readable spec (public, like `/health`).
- **`GET /docs`** — interactive Swagger UI rendered from that spec (Swagger UI assets load from a CDN, so the server ships no extra dependencies).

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

> **Note on `runId` values:** clients should generate a unique `runId` per execution (e.g. include the start timestamp). A hard-coded `runId` reused across executions does not create a new run — each new upload overwrites the previous run's record and attachments, leaving only the latest. See the `runId` resolution notes in the zen-reporter configuration docs.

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

- `400 Bad Request`: Invalid JSON body, missing required fields (`runId`, `runName`, `projectId`, `startedAt`, `endedAt`), invalid timestamps, or non-array `testCases`/`attachments`.
- `403 Forbidden`: `projectId` does not match the authenticated project-scoped API key.
- `409 Conflict`: `runId` already exists for a different tenant.

---

#### `GET /api/v1/runs`

Returns a paginated list of test runs belonging to the tenant (and scoped project, if using a project-scoped API key).

**Query Parameters**:

- `page` (number, default: `1`)
- `limit` (number, default: `20`, max: `100`)
- `projectId` (string, optional) — Filter runs by project. Org-wide keys can filter to any project; project-scoped keys always filter by their bound project and return `403 Forbidden` if a different `projectId` is requested.
- `executionEnvironment` (string, optional) — Filter runs by execution environment (e.g. `ci`, `local`).
- `testEnvironment` (string, optional) — Filter runs by target SUT environment (e.g. `staging`, `prod`).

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

Retrieves run summary metrics, lightweight test cases, and attachment records for a specific run.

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
- `projectId` (string, optional) — Filter history aggregation to a single project (enforced to match for project-scoped API keys; returns `403 Forbidden` on mismatch).
- `executionEnvironment` (string, optional) — Filter history aggregation by execution environment (e.g. `ci`, `local`).
- `testEnvironment` (string, optional) — Filter history aggregation by target SUT environment (e.g. `staging`, `prod`).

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
  "bucket": "zen-reports"
}
```

_(Note: For Azure Blob Storage, `headers` will include `{"x-ms-blob-type": "BlockBlob"}` which `RemoteHistoryStore` automatically transmits._)

The client then executes a direct HTTP PUT:

```bash
curl -X PUT -T trace.zip -H "Content-Type: application/zip" "$uploadUrl"
```

---

### 7. Execute Read-Only SQL Query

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

### 8. Introspect Database Schema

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
        { "name": "id", "type": "uuid", "nullable": false },
        { "name": "project_id", "type": "text", "nullable": false }
      ]
    }
  ]
}
```
