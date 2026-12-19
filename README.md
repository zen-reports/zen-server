# @zen-reports/zen-server

[![License: FSL-1.1-MIT](https://img.shields.io/badge/License-FSL--1.1--MIT-red.svg)](LICENSE)

Backend ingestion and asset management service for [Zen Reports](https://github.com/zen-reports/zen-reports).

> **Restrictive License Notice (FSL-1.1-MIT)**:
> `@zen-reports/zen-server` is licensed under the **Functional Source License, Version 1.1, MIT Future License ([FSL-1.1-MIT](LICENSE))**.
>
> - **Permitted Purposes**: Internal company/enterprise use, testing infrastructure, non-commercial education, and non-commercial research.
> - **Competing Use Restriction**: You may **not** make the Software available to others in any commercial product or service that competes with, substitutes for, or offers substantially similar functionality as `@zen-reports/zen-server`.
> - **Change Date**: Two years after each release date, that version converts automatically to the standard MIT License.
>
> Note: The core test reporter and viewer packages ([`@zen-reports/zen-reporter-playwright`](https://github.com/zen-reports/zen-reports), `@zen-reports/zen-reporter-vitest`, `@zen-reports/zen-cli`, `@zen-reports/zen-core`, `@zen-reports/zen-ui`) are licensed under the permissive MIT License. `zen-server` is an optional, standalone ingestion service. Zen Reports functions completely standalone with embedded SQLite (`history.db`) without requiring `zen-server`.

---

## Overview

The Zen Reports backend server provides multi-tenant ingestion, reporting, and asset management for cross-run history persistence in CI/CD pipelines and hosted team dashboards:

- **High-Performance Ingestion**: Streaming ingestion API built with [Hono](https://hono.dev/) on Node.js.
- **Relational Run History**: Powered by PostgreSQL and [Drizzle ORM](https://orm.drizzle.team/).
- **Multi-Cloud Direct Binary Uploads**: Presigned PUT and SAS upload URLs allow test runners (Playwright, Vitest) to upload traces, videos, and screenshots directly to **AWS S3** (or S3-compatible: MinIO, Cloudflare R2), **Google Cloud Storage (GCS)**, or **Microsoft Azure Blob Storage** without routing large payloads through the API server.
- **Multi-Tenant Security**: Tenant isolation enforced by hashed SHA-256 API keys.
- **Lazy Loading**: Enables the Zen Reports UI dashboard to lazily fetch heavy per-test details (step trees, console stdout/stderr, stack traces, and presigned asset URLs) on demand.

---

## Architecture

```mermaid
flowchart LR
    subgraph Clients["Clients"]
        A["Test Runner (RemoteHistoryStore)"]
        B["Browser Dashboard (zen-ui)"]
    end

    subgraph Server["zen-server (Hono + Node.js)"]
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

## Prerequisites

- **Node.js**: `>= 22.12.0` (LTS 22, 24, or 26 recommended)
- **PostgreSQL**: `>= 14`
- **Object Storage**: AWS S3, Google Cloud Storage, Azure Blob Storage, or local S3-compatible service (e.g. MinIO).

---

## Quick Start

### 1. Installation

```bash
git clone https://github.com/zen-reports/zen-server.git
cd zen-server
npm install
```

### 2. Environment Configuration

Copy `.env.example` to `.env` in the root directory, or create `.env` manually:

```env
PORT=3000
DATABASE_URL=postgresql://postgres:postgres@localhost:5432/zen_reporter
STORAGE_PROVIDER=s3
```

See [docs/api.md](docs/api.md#configuration) for the required environment variables for each storage provider (`s3`, `gcp`, and `azure`).

#### Logging

Logs are structured JSON lines. By default they go to stdout, so container platforms (Docker, etc.) capture and rotate them; set `LOG_DIR` to write daily-rotated files instead (bare-metal friendly):

| Variable             | Description                                                                   | Default                        |
| :------------------- | :---------------------------------------------------------------------------- | :----------------------------- |
| `LOG_LEVEL`          | `trace`, `debug`, `info`, `warn`, `error`, `fatal`, or `silent`               | `debug` (`info` in production) |
| `LOG_DIR`            | Directory for daily-rotated log files; when unset, logs go to stdout          | _unset (stdout)_               |
| `LOG_RETENTION_DAYS` | Number of days of rotated log files to keep; `0` disables pruning             | `30`                           |
| `LOG_REQUESTS`       | Set to `false` to suppress per-request access lines                           | `true`                         |
| `LOG_PRETTY`         | `true`/`false` to force human-readable stdout output; auto-detected otherwise | auto (TTY + non-production)    |

Client errors (4xx) are logged at `warn`; unhandled server errors at `error` with stack traces. Access lines record method, path, status, and duration; health probes (`/health`) are excluded. File output is always JSON so log shippers can parse it; pretty formatting applies to the stdout sink only. On each daily rotation, rotated files older than `LOG_RETENTION_DAYS` are pruned. Startup verifies that `LOG_DIR` can be created and is writable; if it cannot, the server aborts with a clear error instead of starting with an unusable log directory.

### 3. Database Migrations

Apply database schemas and migrations via Drizzle Kit:

```bash
npm run db:migrate
```

### 4. Running the Server

#### Development Mode (with live reload)

```bash
npm run dev
```

#### Production Mode

```bash
npm run build
npm start
```

`npm start` loads `.env` when it exists (real environment variables take precedence). Deployed servers receive configuration from the platform environment instead.

On startup the server verifies its configuration, database, and storage — and, in production, that at least one API key exists. Transient connection failures are retried a few times; if any check still fails, the server prints a clear error and exits.

Upon initial startup in development mode, the server automatically bootstraps a default development tenant:

- **Tenant ID**: `default-tenant`
- **Default Project ID**: `default-project` (override with `ZEN_DEV_PROJECT_ID`)
- **Development Project API Key (read/write, scoped to `default-project`)**: `zr_live_dev_api_key_12345`
- **Development Org Admin Key (org-wide, read-only)**: `zr_live_dev_admin_key_12345`

---

## Connecting Test Runners

### Playwright (`playwright.config.ts`)

In your Playwright test repository configured with `@zen-reports/zen-reporter-playwright`:

```ts
import { defineConfig } from '@playwright/test';

export default defineConfig({
  reporter: [
    [
      '@zen-reports/zen-reporter-playwright',
      {
        history: {
          mode: 'remote',
          serverUrl: process.env.ZEN_SERVER_URL || 'http://localhost:3000',
          apiKey: process.env.ZEN_REPORTER_API_KEY || 'zr_live_dev_api_key_12345',
          projectId: 'default-project',
        },
      },
    ],
  ],
});
```

### Vitest (`vitest.config.ts`)

In your Vitest repository configured with `@zen-reports/zen-reporter-vitest`:

```ts
import { defineConfig } from 'vitest/config';
import { ZenVitestReporter } from '@zen-reports/zen-reporter-vitest';

export default defineConfig({
  test: {
    reporters: [
      new ZenVitestReporter({
        history: {
          mode: 'remote',
          serverUrl: process.env.ZEN_SERVER_URL || 'http://localhost:3000',
          apiKey: process.env.ZEN_REPORTER_API_KEY || 'zr_live_dev_api_key_12345',
          projectId: 'default-project',
        },
      }),
    ],
  },
});
```

---

## REST API Reference

The running server also exposes interactive API docs: Swagger UI at `/docs` and the machine-readable OpenAPI 3.0.3 spec at `/openapi.json` (both public, like `/health`).

See the full API specification in [docs/api.md](docs/api.md):

- `GET /health`: Health status endpoint.
- `POST /api/v1/runs`: Ingest completed test run metadata and test cases.
- `GET /api/v1/runs`: Paginated run listing for the authenticated tenant (supports `?projectId=...`, `?executionEnvironment=...`, `?testEnvironment=...`, and project-scoped API keys).
- `GET /api/v1/projects`: Project directory summary (`projectId`, `projectName`, `runCount`, `lastRunAt`, `lastRunStatus`) for the authenticated tenant/scope.
- `GET /api/v1/history?windowSize=50`: Aggregated `HistoryData` payload (supports `?projectId=...`, `?executionEnvironment=...`, `?testEnvironment=...`; runs with `project_id`, project durations, and step categories, plus flaky, regressions, slowest, and files).
- `GET /api/v1/runs/:runId`: Fetch run summary and lightweight test cases.
- `GET /api/v1/runs/:runId/tests/:testId`: Lazy-load execution details and presigned attachment URLs for a single test.
- `POST /api/v1/runs/:runId/attachments/presign`: Request presigned upload URL for direct attachment upload.
- `POST /api/v1/query`: Execute ad-hoc read-only `SELECT`/`WITH` SQL analytics queries inside a `READ ONLY` transaction with a `5000ms` timeout, bounded row limit (default `100`, max `500`), and tenant/project RLS isolation (supports read-only API keys).
- `GET /api/v1/schema`: Introspect public PostgreSQL tables, column names, data types, and nullability (excluding internal tables, cached for 5 minutes).

---

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for local development setup (including object-storage emulators), the unit test suite (`npm test`, `npm run test:coverage`), and the required checks. Continuous integration runs typecheck and the tests on every push to `main` and on pull requests.

---

## License

This software is licensed under the **Functional Source License, Version 1.1, MIT Future License ([FSL-1.1-MIT](LICENSE))**.
See the [LICENSE](LICENSE) file for the complete terms and conditions.
