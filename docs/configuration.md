# Configuration

The server reads configuration from environment variables or standard defaults:

## Contents

- [Common Settings](#common-settings)
- [Logging Settings](#logging-settings)
- [AWS S3 / S3-Compatible Settings (`STORAGE_PROVIDER=s3`)](#aws-s3--s3-compatible-settings-storage_providers3)
- [Google Cloud Storage Settings (`STORAGE_PROVIDER=gcp`)](#google-cloud-storage-settings-storage_providergcp)
- [Azure Blob Storage Settings (`STORAGE_PROVIDER=azure`)](#azure-blob-storage-settings-storage_providerazure)
- [Development bootstrap](#development-bootstrap)

## Common Settings

| Variable               | Description                                                                                 | Default                                       |
| :--------------------- | :------------------------------------------------------------------------------------------ | :-------------------------------------------- |
| `PORT`                 | HTTP port the server listens on                                                             | `3000`                                        |
| `DATABASE_URL`         | PostgreSQL connection string (required)                                                     | `-`                                           |
| `STORAGE_PROVIDER`     | Cloud storage driver (`s3`, `gcp`, `azure`)                                                 | `s3`                                          |
| `NODE_ENV`             | Set to `production` for production behavior (skips dev seeding; requires an active API key) | `development`                                 |
| `STORAGE_CORS_ORIGINS` | Comma-separated origins allowed for bucket/container CORS (browser uploads)                 | `*` outside production; skipped in production |

> **Port bind failures:** if the server cannot bind `PORT` at startup (the port is already in use, or it is privileged and permission is denied), it logs a single-line hint naming the busy port - plus a free-port suggestion when that port is within the valid range - and exits with code 1. Override with e.g. `PORT=3001`.

## Logging Settings

| Variable             | Description                                                                               | Default                        |
| :------------------- | :---------------------------------------------------------------------------------------- | :----------------------------- |
| `LOG_LEVEL`          | Log level (`trace`, `debug`, `info`, `warn`, `error`, `fatal`, `silent`)                  | `debug` (`info` in production) |
| `LOG_DIR`            | Directory for daily-rotated log files; when unset, logs go to stdout                      | _unset (stdout)_               |
| `LOG_RETENTION_DAYS` | Number of days of rotated log files to keep; `0` disables pruning                         | `30`                           |
| `LOG_REQUESTS`       | Set to `false` to suppress per-request access lines                                       | `true`                         |
| `LOG_PRETTY`         | Force human-readable stdout output (`true`/`false`); auto-detected (TTY + non-production) | auto                           |

Logs are structured JSON lines; by default they go to stdout, and setting `LOG_DIR` switches to daily-rotated files. Access lines record method, path, status, and duration, with health probes (`/health`) excluded. Unhandled errors are logged with stack traces and answered with a generic `500` response. Rotated files older than `LOG_RETENTION_DAYS` are pruned on each daily rotation. Startup verifies that `LOG_DIR` can be created and is writable; if it cannot, the server aborts with a clear error instead of starting with an unusable log directory.

In human-readable (`LOG_PRETTY`) stdout output, error records render as a readable block: the error type and message on the base line, with stack frames indented on the following lines. JSON sinks - plain stdout and `LOG_DIR` files - always keep the full structured error, so log shippers still receive the stack and errno fields.

## AWS S3 / S3-Compatible Settings (`STORAGE_PROVIDER=s3`)

| Variable                | Description                                                 | Default                                      |
| :---------------------- | :---------------------------------------------------------- | :------------------------------------------- |
| `S3_ENDPOINT`           | Custom endpoint for S3-compatible storage (MinIO, R2, Ceph) | _Optional (uses AWS S3 endpoint if omitted)_ |
| `S3_BUCKET`             | S3 bucket name for test attachments                         | `zen-reports`                                |
| `AWS_REGION`            | AWS region                                                  | `us-east-1`                                  |
| `AWS_ACCESS_KEY_ID`     | Storage access key                                          | _Uses AWS SDK credential chain if omitted_   |
| `AWS_SECRET_ACCESS_KEY` | Storage secret access key                                   | _Uses AWS SDK credential chain if omitted_   |

## Google Cloud Storage Settings (`STORAGE_PROVIDER=gcp`)

| Variable                         | Description                                             | Default                                           |
| :------------------------------- | :------------------------------------------------------ | :------------------------------------------------ |
| `GCS_BUCKET`                     | GCS bucket name                                         | `zen-reports`                                     |
| `GCP_PROJECT_ID`                 | Google Cloud project ID                                 | _Optional if defined in service account_          |
| `GOOGLE_APPLICATION_CREDENTIALS` | Path to service account JSON file                       | _Uses Application Default Credentials if omitted_ |
| `STORAGE_EMULATOR_HOST`          | Custom emulator endpoint (e.g. `http://localhost:4443`) | _Optional (uses real GCS if omitted)_             |

## Azure Blob Storage Settings (`STORAGE_PROVIDER=azure`)

| Variable                          | Description                  | Default                                    |
| :-------------------------------- | :--------------------------- | :----------------------------------------- |
| `AZURE_STORAGE_CONTAINER`         | Azure Blob container name    | `zen-reports`                              |
| `AZURE_STORAGE_ACCOUNT_NAME`      | Storage account name         | _Required unless connection string is set_ |
| `AZURE_STORAGE_ACCOUNT_KEY`       | Storage account base64 key   | _Required unless connection string is set_ |
| `AZURE_STORAGE_CONNECTION_STRING` | Full Azure connection string | _Optional alternative to account name/key_ |

## Development bootstrap

When `NODE_ENV` is not `production`, the server seeds a development tenant and API keys on startup so local testing needs no manual provisioning. These variables override the seeded defaults:

| Variable                | Description                                  | Default                       |
| :---------------------- | :------------------------------------------- | :---------------------------- |
| `ZEN_DEV_PROJECT_ID`    | Project ID for the seeded development tenant | `default-project`             |
| `ZEN_DEV_API_KEY`       | Project-scoped read/write API key            | `zr_live_dev_api_key_12345`   |
| `ZEN_DEV_ADMIN_API_KEY` | Org-wide read-only admin API key             | `zr_live_dev_admin_key_12345` |

These are public development defaults - never use them in production. The bootstrap is skipped when `NODE_ENV=production`, and the startup preflight then requires at least one explicitly provisioned API key.
