import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import * as schema from './schema.js';

// DATABASE_URL is required. Entry points (server startup checks, zs CLI) validate it
// before any query runs, so an unset value never silently targets a default database.
export const connectionString = process.env.DATABASE_URL ?? '';

export const sql = postgres(connectionString, { max: 10 });
export const db = drizzle(sql, { schema });
