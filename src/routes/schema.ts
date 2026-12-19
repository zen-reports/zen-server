import { sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { db } from '../db/index.js';
import type { Env } from '../types.js';

export const schemaRouter = new Hono<Env>();

const EXCLUDED_TABLES = ['api_keys', 'tenants'];
const SCHEMA_CACHE_TTL_MS = 5 * 60 * 1000;

interface InformationSchemaRow {
  table_name: string;
  column_name: string;
  data_type: string;
  is_nullable: string;
}

export interface SchemaColumn {
  name: string;
  type: string;
  nullable: boolean;
}

export interface SchemaTable {
  name: string;
  columns: SchemaColumn[];
}

let cachedSchema: { tables: SchemaTable[]; expiresAt: number } | null = null;

/**
 * Clears the in-memory schema cache. Useful in tests or after migrations.
 */
export function clearSchemaCache(): void {
  cachedSchema = null;
}

/**
 * GET /api/v1/schema - Introspect public PostgreSQL tables and columns.
 *
 * Queries `information_schema.columns` for the `public` schema, excluding
 * internal/sensitive tables (`api_keys`, `tenants`), and caches the result
 * in-memory for 5 minutes.
 */
schemaRouter.get('/', async (c) => {
  const now = Date.now();
  if (cachedSchema && cachedSchema.expiresAt > now) {
    return c.json({ tables: cachedSchema.tables });
  }

  const excludedList = sql.join(
    EXCLUDED_TABLES.map((t) => sql`${t}`),
    sql`, `
  );

  const rows = await db.execute(sql`
    SELECT
      table_name,
      column_name,
      data_type,
      is_nullable
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name NOT IN (${excludedList})
    ORDER BY table_name, ordinal_position
  `);

  const tableMap = new Map<string, SchemaColumn[]>();
  for (const row of rows as unknown as InformationSchemaRow[]) {
    let cols = tableMap.get(row.table_name);
    if (!cols) {
      cols = [];
      tableMap.set(row.table_name, cols);
    }
    cols.push({
      name: row.column_name,
      type: row.data_type,
      nullable: row.is_nullable === 'YES',
    });
  }

  const tables: SchemaTable[] = Array.from(tableMap.entries()).map(([name, columns]) => ({
    name,
    columns,
  }));

  cachedSchema = { tables, expiresAt: now + SCHEMA_CACHE_TTL_MS };

  return c.json({ tables });
});
