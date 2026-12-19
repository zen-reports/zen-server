import { Hono } from 'hono';
import { openApiSpec } from '../openapi.js';

/**
 * Public OpenAPI documentation routes:
 * - `GET /openapi.json` serves the machine-readable OpenAPI 3.0.3 spec.
 * - `GET /docs` renders it with Swagger UI (loaded from a CDN, so the server
 *   ships no extra dependencies).
 *
 * Both routes are unauthenticated, like `/health`.
 */
export const docsRouter = new Hono();

/** Swagger UI page pointing at the served OpenAPI spec (relative URL works behind any base path). */
const SWAGGER_UI_VERSION = '5.18.2';
const SWAGGER_UI_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>zen-server API — Swagger UI</title>
    <link rel="stylesheet" href="https://unpkg.com/swagger-ui-dist@${SWAGGER_UI_VERSION}/swagger-ui.css" />
    <style>
      body { margin: 0; }
    </style>
  </head>
  <body>
    <div id="swagger-ui"></div>
    <script src="https://unpkg.com/swagger-ui-dist@${SWAGGER_UI_VERSION}/swagger-ui-bundle.js" crossorigin></script>
    <script>
      window.ui = SwaggerUIBundle({
        url: './openapi.json',
        dom_id: '#swagger-ui',
        deepLinking: true,
        displayRequestDuration: true,
        docExpansion: 'list',
        persistAuthorization: true,
      });
    </script>
  </body>
</html>
`;

const OPENAPI_JSON = JSON.stringify(openApiSpec);

docsRouter.get('/openapi.json', (c) =>
  c.body(OPENAPI_JSON, 200, { 'Content-Type': 'application/json; charset=utf-8' })
);

docsRouter.get('/docs', (c) => c.html(SWAGGER_UI_HTML));
