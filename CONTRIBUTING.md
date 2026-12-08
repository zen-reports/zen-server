# Contributing & Local Testing

This guide covers setting up `zen-server` locally with container emulators for each supported object storage provider (`s3`, `gcp`, and `azure`).

## Prerequisites

- Node.js & npm
- PostgreSQL (running locally or via container)
- Podman (or Docker) for running local object storage emulators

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
