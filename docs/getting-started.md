# Getting Started

Follow these steps in order to deploy `zen-server` and connect your test runners. Each step builds on the previous one.

Server environment variables used in these steps are documented in [Configuration](configuration.md).

## Contents

- [1. Prerequisites](#1-prerequisites)
- [2. Configure the Server](#2-configure-the-server)
- [3. Apply Database Migrations](#3-apply-database-migrations)
- [4. Provision a Tenant and API Key](#4-provision-a-tenant-and-api-key)
- [5. Run the Server](#5-run-the-server)
  - [Local hosting](#local-hosting)
  - [Production](#production)
- [6. Deploy with Docker](#6-deploy-with-docker)
- [7. Connect a Test Runner](#7-connect-a-test-runner)
  - [Playwright (`playwright.config.ts`)](#playwright-playwrightconfigts)
  - [Vitest (`vitest.config.ts`)](#vitest-vitestconfigts)

## 1. Prerequisites

- **Node.js**: `>= 24.0.0` (LTS 24 or 26 recommended)
- **PostgreSQL**: `>= 14`
- **Object Storage**: AWS S3, Google Cloud Storage, Azure Blob Storage, or local S3-compatible service (e.g. MinIO).

On startup the server validates its configuration and dependencies before serving: it requires `DATABASE_URL`, verifies the database is reachable, confirms the storage backend is usable (creating the bucket/container if missing), and - in production - checks that at least one active API key exists. Transient connection failures are retried a few times with a short delay between attempts, while permanent failures (bad credentials, a missing database) fail immediately; each attempt is bounded by a timeout. If any check fails, it prints a clear per-service error and exits instead of starting in a broken state.

## 2. Configure the Server

Set the database URL and storage provider before running migrations or starting the server. Create a `.env` file (or export the variables) with at least:

```bash
DATABASE_URL=postgresql://user:password@localhost:5432/zen_reports
STORAGE_PROVIDER=s3          # s3 | gcp | azure
```

Then set the bucket/container variable for your provider (`S3_BUCKET`, `GCS_BUCKET`, or `AZURE_STORAGE_CONTAINER`) and its credentials (`AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` for S3, `GOOGLE_APPLICATION_CREDENTIALS` for GCS, `AZURE_STORAGE_CONNECTION_STRING` for Azure). `DATABASE_URL` is required for migrations and startup; the storage settings are needed before the server starts (the startup preflight verifies the backend is usable). See [Configuration](configuration.md) for the full list of variables, including logging, `PORT`, and defaults.

## 3. Apply Database Migrations

Apply the database schema and migrations:

```bash
npm run db:migrate      # from a source checkout (loads .env when present)
# or
zs migrate              # with the installed CLI (requires DATABASE_URL in the environment)
```

## 4. Provision a Tenant and API Key

The server is multi-tenant: every run, test, and attachment belongs to a tenant, and API keys are scoped to a tenant (and optionally a single project). Provision a tenant and its keys with the `zs` CLI, which talks to the database directly (no running server required):

```bash
# Create a tenant (id defaults to a slug of the name; creates no API keys)
zs tenant create "Your Org"

# Add a project-scoped read/write key for your CI runner
zs key create --tenant your-org --project web --name "Web CI" --key-env ZEN_WEB_KEY

# Optional: add an org-wide, read-only key for cross-project dashboards and SQL queries
zs key create --tenant your-org --name "Admin Dashboard" --key-env ZEN_ADMIN_KEY
```

Inside this repository, `npm run tenant` and `npm run key` are equivalent to `zs tenant` and `zs key` and load `.env` automatically when it exists (real environment variables take precedence). The standalone `zs` binary does not read `.env` automatically - export `DATABASE_URL` in your shell or pass it inline (e.g. `DATABASE_URL=... zs tenant list`), or load a file with `npx tsx --env-file-if-exists=.env src/cli.ts ...` inside a checkout. The plaintext key is printed exactly once and stored only as a SHA-256 hash, so save it to your secret manager or CI secrets immediately. In production the server refuses to start until at least one active (non-revoked) key exists, so provision keys before or alongside the first start. For local evaluation you can skip this step - `npm run dev` seeds a default tenant and development keys automatically (see [Contributing](../CONTRIBUTING.md)).

See [Tenants & Keys](tenants-and-keys.md) for the full key strategy and deployment recipes.

## 5. Run the Server

Run `zen-server` on your own infrastructure, or deploy it to production.

### Local hosting

Host the server on your own machine or network. From a source checkout, build and start it:

```bash
npm run build
npm start
```

Or install the npm package and run it without a repository checkout:

```bash
npm i -g @zen-reports/zen-server
zs                 # start the server (same as `zs serve`)
```

`npm start` loads `.env` when it exists (real environment variables take precedence); deployed servers receive configuration from the platform environment instead. Point `DATABASE_URL` and the storage variables at your own services (step 2), and provision an API key (step 4) - development seed keys are only for development mode and are never used here.

The server listens on `PORT` (default `3000`). If that port is already taken at startup, the server exits with code 1 after logging a single-line hint naming the busy port and suggesting a free one - override with e.g. `PORT=3001 npm start`.

### Production

For a production-grade deployment - one-off migrations, provisioning, health checks, scaling, and orchestration - see [Deployment](deployment.md). Run the server with `NODE_ENV=production` and at least one active API key; it refuses to start otherwise.

## 6. Deploy with Docker

If you prefer containerized deployment, a production image is published to the GitHub Container Registry on each release. Pull and run it:

```bash
docker pull ghcr.io/zen-reports/zen-server:1.0.0
docker run --rm -p 3000:3000 \
  -e DATABASE_URL=postgres://user:pass@db.internal:5432/zen \
  -e STORAGE_PROVIDER=azure \
  -e AZURE_STORAGE_CONNECTION_STRING="..." \
  ghcr.io/zen-reports/zen-server:1.0.0
```

The image's entrypoint is `zs`, so `docker run` with no arguments starts the server (`zs serve`), and CLI arguments append: `docker run --rm -e DATABASE_URL=... ghcr.io/zen-reports/zen-server:1.0.0 tenant create "Acme Inc"` (then run `key create --tenant acme-inc ...` to provision API keys).

For the full production setup - migrations, provisioning, health checks, scaling, and orchestration - see [Deployment](deployment.md).

## 7. Connect a Test Runner

Zen Reports ships reporter packages for the supported test runners. Each reporter pushes run metadata and artifacts to the server; configure it with your server URL and an API key, sourced from your environment or CI secrets (never committed to the repository).

| Runner     | Reporter package                       |
| ---------- | -------------------------------------- |
| Playwright | `@zen-reports/zen-reporter-playwright` |
| Vitest     | `@zen-reports/zen-reporter-vitest`     |

Any other test runner can post directly to the REST API - see the [API reference](api.md).

### Playwright (`playwright.config.ts`)

```ts
import { defineConfig } from '@playwright/test';

export default defineConfig({
  reporter: [
    [
      '@zen-reports/zen-reporter-playwright',
      {
        history: {
          mode: 'remote',
          // serverUrl and apiKey come from your environment / CI secrets
          serverUrl: process.env.ZEN_SERVER_URL,
          apiKey: process.env.ZEN_REPORTER_API_KEY,
          projectId: 'default-project',
        },
      },
    ],
  ],
});
```

### Vitest (`vitest.config.ts`)

```ts
import { defineConfig } from 'vitest/config';
import { ZenVitestReporter } from '@zen-reports/zen-reporter-vitest';

export default defineConfig({
  test: {
    reporters: [
      new ZenVitestReporter({
        history: {
          mode: 'remote',
          // serverUrl and apiKey come from your environment / CI secrets
          serverUrl: process.env.ZEN_SERVER_URL,
          apiKey: process.env.ZEN_REPORTER_API_KEY,
          projectId: 'default-project',
        },
      }),
    ],
  },
});
```
