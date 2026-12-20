# Architecture & Tech Stack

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

## Source Layout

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
