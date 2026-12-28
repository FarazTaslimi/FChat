import { Pool, types } from 'pg'
import type { Db } from './db'

// Timestamps are epoch milliseconds stored as DOUBLE PRECISION, but COUNT(*)
// returns bigint as a string by default. Return those as numbers too.
types.setTypeParser(20, (value: string) => Number(value))

/** Postgres adapter for production (Liara Postgres). */
export function createPgDb(connectionString: string): Db {
  const pool = new Pool({
    connectionString,
    max: 10,
    // Liara managed databases may not require TLS; allow either.
    ssl:
      /sslmode=require/.test(connectionString) ||
      process.env.DATABASE_SSL === 'true'
        ? { rejectUnauthorized: false }
        : undefined,
  })
  const base = {
    async query<T>(sql: string, params: unknown[] = []) {
      const result = await pool.query(sql, params as unknown[])
      return result.rows as T[]
    },
    async one<T>(sql: string, params: unknown[] = []) {
      const result = await pool.query(sql, params as unknown[])
      return (result.rows[0] as T) ?? null
    },
    async run(sql: string, params: unknown[] = []) {
      const result = await pool.query(sql, params as unknown[])
      return result.rowCount ?? 0
    },
  }
  const db: Db = {
    ...base,
    async transaction<T>(fn: (tx: Db) => Promise<T>): Promise<T> {
      const client = await pool.connect()
      try {
        await client.query('BEGIN')
        const tx: Db = {
          async query<R>(sql: string, params: unknown[] = []) {
            return (await client.query(sql, params as unknown[])).rows as R[]
          },
          async one<R>(sql: string, params: unknown[] = []) {
            return (
              ((await client.query(sql, params as unknown[])).rows[0] as R) ??
              null
            )
          },
          async run(sql: string, params: unknown[] = []) {
            return (await client.query(sql, params as unknown[])).rowCount ?? 0
          },
          transaction: (inner) => inner(tx),
          close: async () => undefined,
        }
        const value = await fn(tx)
        await client.query('COMMIT')
        return value
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined)
        throw error
      } finally {
        client.release()
      }
    },
    close: () => pool.end(),
  }
  return db
}
