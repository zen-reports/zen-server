# Contributing & Local Testing

This guide covers setting up `zen-server` locally with container emulators for each supported object storage provider (`s3`, `gcp`, and `azure`).

Environment variables used here are documented in [Configuration](docs/configuration.md).

## Prerequisites

- Node.js & npm
- PostgreSQL (running locally or via container)
- Podman (or Docker) for running local object storage emulators

A `docker-compose.yml` at the repository root starts the two services local development needs - PostgreSQL and a MinIO (S3-compatible) object store. Bring them up before the steps below:

```bash
docker compose up -d
```

## Common Setup

1. Install dependencies and run database migrations:

   ```bash
   npm install
   npm run db:migrate
   ```

2. Create a `.env` file with the common settings:

   ```env
   PORT=3000
   DATABASE_URL=postgresql://postgres:postgres@localhost:5432/zen_reporter
   ```

3. Add the provider-specific variables from one of the sections below, then start the server (which loads `.env` automatically):

   ```bash
   npm run dev
   ```

---

## Development server & default keys

When `NODE_ENV` is not `production` (the default for `npm run dev`), the server bootstraps a development tenant on startup so local testing needs no manual provisioning:

- **Tenant ID**: `default-tenant`
- **Default project ID**: `default-project` (override with `ZEN_DEV_PROJECT_ID`)
- **Project API key** (scoped to `default-project`, read/write): `zr_live_dev_api_key_12345` (override with `ZEN_DEV_API_KEY`)
- **Org admin key** (org-wide, read-only): `zr_live_dev_admin_key_12345` (override with `ZEN_DEV_ADMIN_API_KEY`)
- **Storage bucket/container**: initialized if not already present.

These are public development defaults - never use them in production. In production (`NODE_ENV=production`) the bootstrap is skipped and the startup preflight requires at least one explicitly provisioned API key (see [Tenants & Keys](docs/tenants-and-keys.md)).

Running a second instance on the same machine? The first one holds port `3000`, so the second exits with a hint naming the busy port - start it with e.g. `PORT=3001 npm run dev`.

## Unit Tests

Tests use Node's built-in test runner (`node:test`) through `tsx`, so there are no test-framework dependencies. Test files live next to the code they cover (`src/**/*.test.ts`).

```bash
npm test               # run the full suite
npm run test:coverage  # run with a coverage report
```

`test:coverage` enforces minimum line, branch, and function coverage thresholds and fails when they drop. The report covers production code only - database infrastructure (`src/db/**`) and test files are excluded.

### Tests are required

Every change that alters behavior must ship with tests:

- **New features and bug fixes** need unit tests covering the added or fixed behavior.
- **Refactors** must keep the existing suite green; add tests when refactoring logic that has none.
- Run the full check suite before committing: `npm run typecheck`, `npm run lint`, `npm run spellcheck`, `npm run format:check`, then `npm test` - static checks first so the suite runs once against the final state. The pre-commit hook additionally runs lint, spellcheck, and formatting on staged files.

Conventions:

- Keep unit tests free of real network and database access. Inject fakes through the storage provider constructors or mock the SDK boundary - see `src/services/storage.test.ts`.
- Isolate environment variables: snapshot and restore every `process.env` key a test touches - see `src/preflight.test.ts`.
- Prefer testing behavior over implementation: assert on returned values, thrown messages, and recorded calls.

---

## Committing

Use conventional commit messages with a clear scope (`feat(startup): ...`, `fix(storage): ...`, `test: ...`, `docs: ...`) and a body explaining what changed and why.

Keep commits focused, and keep every commit green. When a change spans source and test boundaries, prefer a single cohesive commit so the full check suite (including the coverage thresholds) passes at every commit. Split into sequential commits (source first, tests after) only when each intermediate commit still passes all checks.

---

## Releasing

The Docker image is published to the GitHub Container Registry (`ghcr.io/zen-reports/zen-server`) by `.github/workflows/docker.yml`. To release a new version, push a git tag like `v1.0.0`:

```bash
git tag v1.0.0
git push origin v1.0.0
```

The workflow builds the image and pushes it as `ghcr.io/zen-reports/zen-server:1.0.0` (plus a `1.0` minor tag). Consumers pull it with `docker pull ghcr.io/zen-reports/zen-server:1.0.0`.

## Local Storage Emulators

### 1. S3-Compatible (MinIO)

Start MinIO with Podman:

```bash
podman pull docker.io/minio/minio
podman run -d --name minio \
  -p 9090:9000 -p 9091:9001 \
  -e MINIO_ROOT_USER=mock_access_key \
  -e MINIO_ROOT_PASSWORD=mock_secret_key \
  docker.io/minio/minio server /data --console-address ":9001"
```

Add to `.env`:

```env
STORAGE_PROVIDER=s3
S3_ENDPOINT=http://localhost:9090
S3_BUCKET=zen-reports
AWS_REGION=us-east-1
AWS_ACCESS_KEY_ID=mock_access_key
AWS_SECRET_ACCESS_KEY=mock_secret_key
```

---

### 2. Google Cloud Storage (`fake-gcs-server`)

Start `fake-gcs-server` with Podman:

```bash
podman pull docker.io/fsouza/fake-gcs-server
podman run -d --name fake-gcs -p 4443:4443 docker.io/fsouza/fake-gcs-server -scheme http
```

Add to `.env`:

```env
STORAGE_PROVIDER=gcp
GCS_BUCKET=zen-reports
GCP_PROJECT_ID=test-project
STORAGE_EMULATOR_HOST=http://localhost:4443
```

---

### 3. Azure Blob Storage (`azurite`)

Start Azurite with Podman:

```bash
podman pull mcr.microsoft.com/azure-storage/azurite
podman run -d --name azurite -p 10000:10000 mcr.microsoft.com/azure-storage/azurite azurite-blob --blobHost 0.0.0.0
```

Add to `.env`:

```env
STORAGE_PROVIDER=azure
AZURE_STORAGE_CONTAINER=zen-reports
AZURE_STORAGE_CONNECTION_STRING="DefaultEndpointsProtocol=http;AccountName=devstoreaccount1;AccountKey=Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==;BlobEndpoint=http://127.0.0.1:10000/devstoreaccount1;"
```

---

## Cleanup

Stop and remove the local emulator containers when finished:

```bash
podman stop minio fake-gcs azurite && podman rm minio fake-gcs azurite
```
