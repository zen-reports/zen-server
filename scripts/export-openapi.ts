/**
 * Exports the OpenAPI spec from `src/openapi.ts` to the static `docs/openapi.json`
 * copy used by external tooling (Postman imports, client generation, CI validation).
 *
 * Run with `npm run openapi:export` after editing the spec.
 */
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { openApiSpec } from '../src/openapi.js';

const outPath = fileURLToPath(new URL('../docs/openapi.json', import.meta.url));
writeFileSync(outPath, `${JSON.stringify(openApiSpec, null, 2)}\n`);
console.log(`Wrote ${outPath}`);
