/**
 * Unit tests for the OpenAPI documentation routes in `docs.ts`.
 *
 * Verifies that `GET /openapi.json` serves a well-formed OpenAPI 3.0.3 spec
 * covering every mounted endpoint, and that `GET /docs` renders a Swagger UI
 * page wired to the served spec. No database or network access is required.
 * Run with `npm test`.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';

const { docsRouter } = await import('./docs.js');
const { openApiSpec } = await import('../openapi.js');

/** Mounts the docs router on a bare Hono app, mirroring server.ts. */
function createApp(): Hono {
  const app = new Hono();
  app.route('/', docsRouter);
  return app;
}

/** Every path mounted by the server, which the spec must document. */
const MOUNTED_PATHS = [
  '/health',
  '/api/v1/runs',
  '/api/v1/runs/{runId}',
  '/api/v1/runs/{runId}/tests/{testId}',
  '/api/v1/runs/{runId}/attachments/presign',
  '/api/v1/history',
  '/api/v1/projects',
] as const;

describe('GET /openapi.json', () => {
  it('serves the OpenAPI 3.0.3 spec as JSON', async () => {
    const res = await createApp().request('/openapi.json');
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /application\/json/);

    const spec = (await res.json()) as typeof openApiSpec;
    assert.equal(spec.openapi, '3.0.3');
    assert.equal(spec.info.title, 'zen-server API');
    assert.ok(spec.info.version);
  });

  it('documents every mounted endpoint', () => {
    for (const path of MOUNTED_PATHS) {
      assert.ok(path in openApiSpec.paths, `spec is missing a documented path: ${path}`);
    }
  });

  it('declares both API key security schemes and applies them to /api/v1 operations', () => {
    const schemes = openApiSpec.components.securitySchemes;
    assert.equal(schemes.bearerAuth.type, 'http');
    assert.equal(schemes.bearerAuth.scheme, 'bearer');
    assert.equal(schemes.apiKey.type, 'apiKey');
    assert.equal(schemes.apiKey.in, 'header');
    assert.equal(schemes.apiKey.name, 'X-API-Key');

    for (const [path, pathItem] of Object.entries(openApiSpec.paths)) {
      for (const [method, operation] of Object.entries(pathItem)) {
        if (path === '/health') {
          assert.deepEqual(operation.security, [], '/health must stay public');
        } else {
          assert.deepEqual(
            operation.security,
            [{ bearerAuth: [] }, { apiKey: [] }],
            `${method.toUpperCase()} ${path} must require an API key`
          );
        }
      }
    }
  });

  it('only references schemas and responses that are defined', () => {
    const definedSchemas = Object.keys(openApiSpec.components.schemas);
    const definedResponses = Object.keys(openApiSpec.components.responses);
    const refs =
      JSON.stringify(openApiSpec).match(/#\/components\/(schemas|responses)\/[A-Za-z]+/g) ?? [];
    for (const ref of refs) {
      const match = ref.match(/#\/components\/(schemas|responses)\/([A-Za-z]+)/);
      assert.ok(match, `unparseable $ref: ${ref}`);
      const [, kind, name] = match;
      const pool = kind === 'schemas' ? definedSchemas : definedResponses;
      assert.ok(pool.includes(name), `dangling $ref: ${ref}`);
    }
  });

  it('matches the exported docs/openapi.json file', () => {
    const exportedPath = fileURLToPath(new URL('../../docs/openapi.json', import.meta.url));
    const exported = JSON.parse(readFileSync(exportedPath, 'utf8')) as typeof openApiSpec;
    assert.deepEqual(exported, openApiSpec);
  });
});

describe('GET /docs', () => {
  it('serves a Swagger UI page wired to the served spec', async () => {
    const res = await createApp().request('/docs');
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /text\/html/);

    const html = await res.text();
    assert.match(html, /swagger-ui/i);
    assert.match(html, /openapi\.json/);
    assert.match(html, /SwaggerUIBundle/);
  });
});
