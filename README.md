# @zen-reports/zen-server

[![License: FSL-1.1-MIT](https://img.shields.io/badge/License-FSL--1.1-MIT-green.svg)](LICENSE)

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

## Contents

- [Overview](#overview)
- [Documentation](#documentation)
- [Quick Start](#quick-start)
  - [1. Installation](#1-installation)
  - [2. Environment Configuration](#2-environment-configuration)
  - [3. Migrations & Development Server](#3-migrations--development-server)
- [Connecting a Test Runner](#connecting-a-test-runner)
- [Contributing](#contributing)
- [License](#license)

## Overview

The Zen Reports backend server provides multi-tenant ingestion, reporting, and asset management for cross-run history persistence in CI/CD pipelines and hosted team dashboards:

- **High-Performance Ingestion**: Streaming ingestion API built with [Hono](https://hono.dev/) on Node.js.
- **Relational Run History**: Powered by PostgreSQL and [Drizzle ORM](https://orm.drizzle.team/).
- **Multi-Cloud Direct Binary Uploads**: Presigned PUT and SAS upload URLs allow test runners (Playwright, Vitest) to upload traces, videos, and screenshots directly to **AWS S3** (or S3-compatible: MinIO, Cloudflare R2), **Google Cloud Storage (GCS)**, or **Microsoft Azure Blob Storage** without routing large payloads through the API server.
- **Multi-Tenant Security**: Tenant isolation enforced by hashed SHA-256 API keys.
- **Lazy Loading**: Enables the Zen Reports UI dashboard to lazily fetch heavy per-test details (step trees, console stdout/stderr, stack traces, and presigned asset URLs) on demand.

## Documentation

| Document                                   | Contents                                                                                                                             |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------ |
| [Getting Started](docs/getting-started.md) | Prerequisites, install, migrations, dev/prod runs, npm/Docker deployment, connecting test runners                                    |
| [Configuration](docs/configuration.md)     | Environment variables: server, logging, and storage providers (S3, GCS, Azure)                                                       |
| [Tenants & Keys](docs/tenants-and-keys.md) | Tenant/API key provisioning CLI, key strategy, and best practices                                                                    |
| [Deployment](docs/deployment.md)           | Production deployment: published image, dependencies, one-off migrations and provisioning, health checks, scaling, and orchestration |
| [API Reference](docs/api.md)               | Authentication, all REST endpoints, OpenAPI/Swagger UI                                                                               |
| [Architecture](docs/architecture.md)       | Tech stack, data-flow diagram, and source layout                                                                                     |

## Quick Start

**Prerequisites**: Node.js `>= 24.0.0`, PostgreSQL `>= 14`, and an object storage backend (AWS S3 or S3-compatible, GCS, or Azure Blob).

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

See [docs/configuration.md](docs/configuration.md) for all environment variables, including logging and per-provider settings.

### 3. Migrations & Development Server

```bash
npm run db:migrate
npm run dev
```

For production builds, deployment from the npm package or Docker, and full test-runner setup, see [docs/getting-started.md](docs/getting-started.md).

## Connecting a Test Runner

Point a Zen reporter at the server with an API key and a project id. Full setup for Playwright and Vitest: [docs/getting-started.md](docs/getting-started.md#7-connect-a-test-runner).

```ts
import { defineConfig } from '@playwright/test';

export default defineConfig({
  reporter: [
    [
      '@zen-reports/zen-reporter-playwright',
      {
        history: {
          mode: 'remote',
          serverUrl: process.env.ZEN_SERVER_URL,
          apiKey: process.env.ZEN_REPORTER_API_KEY,
          projectId: 'default-project',
        },
      },
    ],
  ],
});
```

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for local development setup (including object-storage emulators), the unit test suite (`npm test`, `npm run test:coverage`), and the required checks. Continuous integration runs typecheck and the tests on every push to `main` and on pull requests.

## License

This software is licensed under the **Functional Source License, Version 1.1, MIT Future License ([FSL-1.1-MIT](LICENSE))**.
See the [LICENSE](LICENSE) file for the complete terms and conditions.
