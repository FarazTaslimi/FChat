import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import type { Db } from './db'

/**
 * Local development database: Postgres in WebAssembly, stored under ./data/pg.
 * Production uses Liara Postgres through DATABASE_URL.
 */
export async function createPgliteDb(directory = './data/pg'): Promise<Db> {
  mkdirSync(dirname(directory), { recursive: true })
  const pg = new PGlite(directory)
  await pg.waitReady
  return wrap(pg)
}

/** In-memory PGlite for tests. */
export async function createMemoryPgliteDb(): Promise<Db> {
  const pg = new PGlite()
  await pg.waitReady
  return wrap(pg)
}

type Queryable = {
  query<T>(sql: string, params?: unknown[]): Promise<{ rows: T[]; affectedRows?: number }>
}

function wrap(pg: Queryable): Db {
  const db: Db = {
    async query<T>(sql: string, params: unknown[] = []) {
      const result = await pg.query<T>(sql, params)
      return result.rows
    },
    async one<T>(sql: string, params: unknown[] = []) {
      const rows = await db.query<T>(sql, params)
      return rows[0] ?? null
    },
    async run(sql: string, params: unknown[] = []) {
      const result = await pg.query(sql, params)
      return result.affectedRows ?? 0
    },
    async transaction<T>(fn: (tx: Db) => Promise<T>) {
      // PGlite runs in one session, so steps execute in order on this handle.
      await db.run('BEGIN')
      try {
        const value = await fn(db)
        await db.run('COMMIT')
        return value
      } catch (error) {
        await db.run('ROLLBACK').catch(() => undefined)
        throw error
      }
    },
    async close() {
      await (pg as unknown as { close?: () => Promise<void> }).close?.()
    },
  }
  return db
}
