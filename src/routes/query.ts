import { Hono } from 'hono';
import { sql as pgSql } from '../db/index.js';
import type { Env } from '../types.js';

export const queryRouter = new Hono<Env>();

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 500;
const STATEMENT_TIMEOUT_MS = 5000;
const RESTRICTED_TABLES = new Set(['api_keys', 'tenants']);

/**
 * Strips leading SQL whitespace and comments (`-- ...` and `/* ... * /`),
 * then validates that the query is a single `SELECT` or `WITH` statement
 * without embedded semicolons or references to restricted tables (`api_keys`, `tenants`).
 *
 * @param rawSql - Raw SQL string from the request body.
 * @returns The cleaned SQL string (without trailing semicolon) if valid.
 * @throws Error with a descriptive message if validation fails.
 */
export function validateReadOnlySql(rawSql: string): string {
  const trimmed = rawSql.trim();
  if (!trimmed) {
    throw new Error('SQL query must not be empty');
  }

  // Strip a single trailing semicolon if present
  const withoutTrailingSemicolon = trimmed.endsWith(';') ? trimmed.slice(0, -1).trimEnd() : trimmed;
  if (!withoutTrailingSemicolon) {
    throw new Error('SQL query must not be empty');
  }

  const scanResult = scanSqlTokens(withoutTrailingSemicolon);
  if (scanResult.hasSemicolon) {
    throw new Error('Multi-statement queries are not allowed');
  }
  if (scanResult.restrictedTable) {
    throw new Error(`Access to table "${scanResult.restrictedTable}" is not allowed`);
  }

  // Strip leading comments/whitespace to inspect the first keyword
  const firstKeywordMatch =
    stripLeadingCommentsAndWhitespace(withoutTrailingSemicolon).match(/^([a-zA-Z_][a-zA-Z0-9_]*)/);
  const firstKeyword = firstKeywordMatch?.[1]?.toUpperCase();

  if (firstKeyword !== 'SELECT' && firstKeyword !== 'WITH') {
    throw new Error('Only single SELECT or WITH statements are allowed');
  }

  return withoutTrailingSemicolon;
}

/**
 * If `sql` at index `i` starts a `--` line comment or `/* ... * /` block comment
 * (including PostgreSQL nested block comments), returns the index immediately
 * after the comment; otherwise returns `i`.
 */
function skipComment(sql: string, i: number): number {
  const len = sql.length;
  const ch = sql[i];
  const next = sql[i + 1];

  if (ch === '-' && next === '-') {
    let j = i + 2;
    while (j < len && sql[j] !== '\n') j++;
    return j;
  }

  if (ch === '/' && next === '*') {
    let depth = 1;
    let j = i + 2;
    while (j < len && depth > 0) {
      if (sql[j] === '/' && sql[j + 1] === '*') {
        depth++;
        j += 2;
      } else if (sql[j] === '*' && sql[j + 1] === '/') {
        depth--;
        j += 2;
      } else {
        j++;
      }
    }
    return j;
  }

  return i;
}

/**
 * Scans SQL outside comments, string literals (including `E'...'` C-style escapes),
 * dollar-quoted strings, and double-quoted identifiers for `;` and restricted table names.
 */
function scanSqlTokens(sql: string): { hasSemicolon: boolean; restrictedTable: string | null } {
  let i = 0;
  const len = sql.length;

  while (i < len) {
    const afterComment = skipComment(sql, i);
    if (afterComment !== i) {
      i = afterComment;
      continue;
    }

    const ch = sql[i];

    // C-style escape string literal: E'...' or e'...'
    if ((ch === 'E' || ch === 'e') && sql[i + 1] === "'") {
      i += 2;
      while (i < len) {
        if (sql[i] === '\\') {
          i += 2;
        } else if (sql[i] === "'" && sql[i + 1] === "'") {
          i += 2;
        } else if (sql[i] === "'") {
          i++;
          break;
        } else {
          i++;
        }
      }
      continue;
    }

    // Standard single-quoted string literal: '...' (with '' escape)
    if (ch === "'") {
      i++;
      while (i < len) {
        if (sql[i] === "'" && sql[i + 1] === "'") {
          i += 2;
        } else if (sql[i] === "'") {
          i++;
          break;
        } else {
          i++;
        }
      }
      continue;
    }

    // Double-quoted identifier: "..." (with "" escape)
    if (ch === '"') {
      const start = i + 1;
      let ident = '';
      i++;
      while (i < len) {
        if (sql[i] === '"' && sql[i + 1] === '"') {
          ident += '"';
          i += 2;
        } else if (sql[i] === '"') {
          i++;
          break;
        } else {
          ident += sql[i];
          i++;
        }
      }
      if (ident && RESTRICTED_TABLES.has(ident.toLowerCase())) {
        return { hasSemicolon: false, restrictedTable: ident.toLowerCase() };
      }
      void start;
      continue;
    }

    // Dollar-quoted string: $tag$ ... $tag$
    if (ch === '$') {
      const tagMatch = sql.slice(i).match(/^\$([a-zA-Z_][a-zA-Z0-9_]*)?\$/);
      if (tagMatch) {
        const tag = tagMatch[0];
        const endIdx = sql.indexOf(tag, i + tag.length);
        if (endIdx !== -1) {
          i = endIdx + tag.length;
          continue;
        }
      }
    }

    if (ch === ';') {
      return { hasSemicolon: true, restrictedTable: null };
    }

    // Unquoted identifier
    if (/[a-zA-Z_]/.test(ch)) {
      let end = i + 1;
      while (end < len && /[a-zA-Z0-9_]/.test(sql[end])) end++;
      const ident = sql.slice(i, end).toLowerCase();
      if (RESTRICTED_TABLES.has(ident)) {
        return { hasSemicolon: false, restrictedTable: ident };
      }
      i = end;
      continue;
    }

    i++;
  }

  return { hasSemicolon: false, restrictedTable: null };
}

/**
 * Strips leading whitespace, `--` line comments, and `/* ... * /` block comments.
 */
function stripLeadingCommentsAndWhitespace(sql: string): string {
  let i = 0;
  const len = sql.length;

  while (i < len) {
    if (/\s/.test(sql[i])) {
      i++;
    } else {
      const afterComment = skipComment(sql, i);
      if (afterComment !== i) {
        i = afterComment;
      } else {
        break;
      }
    }
  }

  return sql.slice(i);
}

/**
 * POST /api/v1/query - Execute a read-only SQL analytics query against PostgreSQL.
 *
 * Runs inside a `BEGIN READ ONLY` transaction with `SET LOCAL statement_timeout = '5000'`
 * and wraps the query with `LIMIT <limit + 1>` to detect truncation.
 */
queryRouter.post('/', async (c) => {
  let body: { sql?: unknown; limit?: unknown };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'Invalid JSON request body' }, 400);
  }

  if (typeof body.sql !== 'string') {
    return c.json({ error: 'Request body must include a "sql" string' }, 400);
  }

  let limit = DEFAULT_LIMIT;
  if (body.limit !== undefined) {
    if (typeof body.limit !== 'number' || !Number.isFinite(body.limit) || body.limit < 1) {
      return c.json({ error: '"limit" must be a positive integer' }, 400);
    }
    limit = Math.min(Math.floor(body.limit), MAX_LIMIT);
  }

  let cleanedSql: string;
  try {
    cleanedSql = validateReadOnlySql(body.sql);
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : 'Invalid SQL query' }, 400);
  }

  const tenantId = c.get('tenantId');
  const scopedProjectId = c.get('scopedProjectId');
  const boundedSql = `SELECT * FROM (${cleanedSql}) AS _q LIMIT ${limit + 1}`;

  try {
    const result = await pgSql.begin('READ ONLY', async (tx) => {
      await tx.unsafe(`SET LOCAL statement_timeout = '${STATEMENT_TIMEOUT_MS}'`);
      await tx.unsafe("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
      await tx.unsafe("SELECT set_config('app.project_id', $1, true)", [scopedProjectId ?? '']);
      return await tx.unsafe(boundedSql);
    });

    const allRows = result as unknown as Record<string, unknown>[];
    const truncated = allRows.length > limit;
    const rows = truncated ? allRows.slice(0, limit) : allRows;
    const columns =
      rows.length > 0
        ? Object.keys(rows[0])
        : ((result as unknown as { columns?: Array<{ name: string }> }).columns?.map(
            (col) => col.name
          ) ?? []);

    return c.json({
      columns,
      rows,
      rowCount: rows.length,
      truncated,
    });
  } catch (err) {
    const pgErr = err as { code?: string; message?: string };
    if (pgErr?.code === '57014') {
      return c.json({ error: `Query timed out (exceeded ${STATEMENT_TIMEOUT_MS}ms limit)` }, 408);
    }
    return c.json({ error: pgErr?.message || 'Query execution failed' }, 400);
  }
});
