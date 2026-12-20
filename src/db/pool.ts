import 'dotenv/config';
import { Pool, QueryResult, QueryResultRow, types } from 'pg';

// Parse PostgreSQL TIMESTAMPTZ (1184), TIMESTAMP (1114), and INT8/BIGSERIAL (20)
// into ISO-8601 strings and JS numbers to match Fastify OpenAPI schemas and TypeScript types.
types.setTypeParser(1184, (val: string) => new Date(val).toISOString());
types.setTypeParser(1114, (val: string) => new Date(`${val}Z`).toISOString());
types.setTypeParser(20, (val: string) => Number(val));

export const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    max: Number(process.env.PG_POOL_MAX) || 20,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
});

pool.on('error', (err) => {
    console.error('Unexpected PostgreSQL idle client error:', err.message);
});

export function query<T extends QueryResultRow = any>(
    text: string,
    params?: any[]
): Promise<QueryResult<T>> {
    return pool.query<T>(text, params);
}

export async function verifyDatabaseConnection(): Promise<void> {
    if (!process.env.DATABASE_URL) {
        throw new Error('FATAL: DATABASE_URL environment variable is missing');
    }
    await pool.query('SELECT 1');
}

export async function closeDatabasePool(): Promise<void> {
    await pool.end();
}
