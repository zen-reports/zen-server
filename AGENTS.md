# AGENTS.md

Guidance for AI coding agents working in this repository.

## Project

`zen-server` (`@zen-reports/zen-server`) is a Hono-based ingestion and reporting API for Zen Reports. It stores run and test metadata in PostgreSQL and serves presigned upload/download URLs so test runners can push artifacts (traces, videos, screenshots) directly to object storage (S3, Google Cloud Storage, Azure Blob).

- Runtime: Node.js `^24 || ^26`, ESM (`"type": "module"`), strict TypeScript
- Entry point: `src/index.ts`; startup preflight checks: `src/preflight.ts`; storage providers: `src/services/storage.ts`
- Docs layout: `docs/api.md` is the API contract only (authentication + endpoints); setup and operations docs live in `docs/getting-started.md`, `docs/configuration.md`, `docs/tenants-and-keys.md`, and `docs/architecture.md`
- Logging: structured JSON via `src/services/logger.ts` (pino + pino-roll); server logs go through the shared logger, not `console.*` - CLI output in `src/cli.ts` stays on stdout

## Commands

| Command                                       | Purpose                                               |
| --------------------------------------------- | ----------------------------------------------------- |
| `npm run dev`                                 | Dev server with watch mode (loads `.env`)             |
| `npm run build`                               | Type-check and emit to `dist/` (test files excluded)  |
| `npm run typecheck`                           | `tsc --noEmit` over source **and** test files         |
| `npm test`                                    | Run the unit test suite                               |
| `npm run test:coverage`                       | Tests plus a coverage report with enforced thresholds |
| `npm run lint` / `npm run lint:fix`           | ESLint                                                |
| `npm run lint:unused`                         | tsc with unused-locals/parameters checks              |
| `npm run spellcheck`                          | cspell                                                |
| `npm run format:check` / `npm run format:fix` | Prettier                                              |
| `npm run db:migrate`                          | Apply Drizzle migrations                              |
| `npm run openapi:export`                      | Regenerate `docs/openapi.json` from `src/openapi.ts`  |

## Required checks

Run the full suite before committing:

```bash
npm run typecheck && npm run lint && npm run spellcheck && npm run format:check && npm test
```

Static checks run first so the test suite executes once, against the final state after any lint or formatting fixes.

A pre-commit hook (husky + lint-staged) additionally runs ESLint, cspell, and Prettier on staged files. Do not bypass it with `--no-verify`.

## Committing

- Write detailed conventional commit messages with a clear scope (`feat(startup): ...`, `test(storage): ...`, `docs: ...`) and a body explaining what changed and why.
- When a change spans source and test boundaries, prefer a single cohesive commit so every commit passes the full check suite, including the coverage thresholds. Split into sequential commits (e.g., source first, tests after) only when each intermediate commit still passes all checks - never in a way that drops coverage below the thresholds.
- When splitting into multiple commits, confirm the proposed split with the user before committing.
- Never commit without the user's explicit approval.

## Tests are required

Every change that alters behavior must ship with tests:

- New features and bug fixes need unit tests covering the added or fixed behavior.
- Refactors must keep the existing suite green; add tests when refactoring logic that has none.
- Coverage thresholds are enforced by `npm run test:coverage` (85% lines, 85% branches, 70% functions). The run fails when any threshold drops.

### Test conventions

- Tests use Node's built-in runner (`node:test`) through `tsx`. Do not add test-framework dependencies.
- Test files live next to the code they cover: `src/**/*.test.ts`.
- Keep tests free of real network and database access. Inject fakes through provider constructors or mock SDK boundaries - see `src/services/storage.test.ts`.
- Isolate environment variables: snapshot and restore every `process.env` key a test touches - see `src/preflight.test.ts`.
- Prefer behavior assertions: returned values, thrown messages, and recorded calls.

## Build notes

- Test files are excluded from the build: `tsconfig.json` excludes `src/**/*.test.ts`, and `tsconfig.test.json` covers tests for type-checking only. Nothing test-related lands in `dist/`.
- `src/db/migrations/` contains plain SQL executed at runtime. Never edit an applied migration; add a new one with `npm run db:generate`.

## Local testing gotchas

- Emulator setup (MinIO, fake-gcs-server, Azurite) is documented in `CONTRIBUTING.md`.
- The GCS emulator path in `GcpStorageProvider.verifyUsable` talks to the emulator over plain HTTP instead of the SDK: `@google-cloud/storage` requires credentials even when pointed at an emulator, so the SDK path cannot be used there. Keep that branch covered by tests and do not remove it as redundant.
- `mock.module()` in tests must use the `exports` option - the current option on Node 24+. (`namedExports` is deprecated on Node 24+ and was the only option on Node 22, which is no longer supported.)
