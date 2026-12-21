# Deployment

How to run `zen-server` in production.

If you are setting up for the first time, follow [Getting Started](getting-started.md); this document covers production deployment. Server environment variables are documented in [Configuration](configuration.md).

## Contents

- [Deployment shape](#deployment-shape)
- [Use the published image](#use-the-published-image)
- [Provide the dependencies](#provide-the-dependencies)
- [Run the one-off steps](#run-the-one-off-steps)
- [Run replicas and health checks](#run-replicas-and-health-checks)
- [Choose an orchestration platform](#choose-an-orchestration-platform)
- [Gotchas](#gotchas)

## Deployment shape

`zen-server` is a stateless HTTP service. It keeps no local state: run metadata lives in PostgreSQL and uploaded artifacts live in your object storage (S3, GCS, or Azure Blob). You can run one or more identical replicas behind a load balancer and scale them horizontally. The two things that are not optional are the dependencies (a reachable database and a usable storage backend) and the one-off setup steps (migrations and the first API key).

## Use the published image

A production image is published to the GitHub Container Registry on each release. Pin a specific semantic-version tag rather than `latest`, so deploys are reproducible and rollbacks are a one-line change:

```bash
docker pull ghcr.io/zen-reports/zen-server:1.0.0
```

The image ships with `NODE_ENV=production` baked in, so the development tenant bootstrap is skipped. Its entrypoint is `zs`, so `docker run` with no arguments starts the server, and CLI arguments append - useful for the one-off steps below.

## Provide the dependencies

Point the server at managed services rather than running the database or object store in the same container:

- **PostgreSQL**: a managed instance (RDS, Cloud SQL, Neon, Supabase, and similar). Set `DATABASE_URL`.
- **Object storage**: S3, GCS, or Azure Blob. Set `STORAGE_PROVIDER` and the provider's bucket and credentials.

The startup preflight verifies both are reachable and usable before the server binds a port, and exits if either fails - so wire them correctly before the first start. See [Configuration](configuration.md) for the full variable list.

## Run the one-off steps

Migrations are **not** applied automatically when the server starts, and production refuses to start until at least one active API key exists. Run these once per deploy, not on every replica:

```bash
# Apply pending migrations
docker run --rm -e DATABASE_URL=... ghcr.io/zen-reports/zen-server:1.0.0 migrate

# Provision the first tenant and API key
docker run --rm -e DATABASE_URL=... ghcr.io/zen-reports/zen-server:1.0.0 tenant create "Your Org"
docker run --rm -e DATABASE_URL=... ghcr.io/zen-reports/zen-server:1.0.0 key create --tenant your-org --project web --name "Web CI"
```

The plaintext key is printed exactly once - store it in your secret manager immediately. See [Tenants & Keys](tenants-and-keys.md) for the key strategy.

## Run replicas and health checks

Start the server with your configuration and run one or more replicas behind a load balancer:

```bash
docker run -d -p 3000:3000 \
  -e DATABASE_URL=postgres://user:pass@db.internal:5432/zen \
  -e STORAGE_PROVIDER=s3 \
  -e S3_BUCKET=zen-reports \
  -e AWS_ACCESS_KEY_ID=... -e AWS_SECRET_ACCESS_KEY=... \
  ghcr.io/zen-reports/zen-server:1.0.0
```

Point your load balancer or orchestrator health check at `GET /health`, which is public, returns `200`. `PORT` defaults to `3000`.

## Choose an orchestration platform

Any of these works, because the app is stateless:

- **A VM or VPS with Docker Compose** - the simplest option; run the image and keep the dependencies external.
- **A PaaS** (Fly.io, Railway, Render) - push the image, set the environment variables, and run `migrate` as a release step.
- **A cloud container service** (ECS/Fargate, Cloud Run, App Runner) - same shape: pull the image, set env, run migrations once, run replicas.

## Gotchas

- **Migrations are a separate step.** The server never applies them on startup; run `migrate` once per deploy.
- **The preflight aborts startup** if the database or storage is unreachable, or if no active API key exists. Provision and wire everything before the first start.
- **`localhost` inside a container is the container itself.** Always pass an explicit `DATABASE_URL` (and storage endpoint) that points at your real services.
- **Pin the image tag.** `latest` makes rollback and reproducibility painful.
- **Never use the development seed keys in production.** They are public defaults and are only seeded when `NODE_ENV` is not `production`.

- **Port bind failures exit immediately.** A replica that cannot bind `PORT` (busy port or privileged port) logs a single-line hint naming the busy port and suggests a free one, then exits with code 1 - adjust `PORT` or the published port mapping.
