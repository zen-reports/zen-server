/**
 * Unit tests for the OpenAPI spec module in `openapi.ts`.
 *
 * Verifies that `info.version` is derived from `package.json` so the served and
 * exported specs never drift from the published package version. No database or
 * network access is required.
 * Run with `npm test`.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const { openApiSpec } = await import('./openapi.js');

describe('openApiSpec', () => {
  it('derives info.version from package.json', () => {
    const pkgPath = fileURLToPath(new URL('../package.json', import.meta.url));
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version: string };
    assert.equal(openApiSpec.info.version, pkg.version);
  });
});
