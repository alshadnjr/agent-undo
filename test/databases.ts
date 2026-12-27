import { randomUUID } from 'node:crypto'
import { PGlite } from '@electric-sql/pglite'
import pg from 'pg'
import type { Database } from '../src/core/database.ts'
import { pglite } from '../src/core/pglite.ts'
import { postgres } from '../src/node/pg.ts'

export interface TestDatabase {
  database: Database
  /** Runs SQL behind Agent Undo's back, the way another app would. */
  exec(sql: string): Promise<void>
  /** Every row of a table as text, in a fixed order. */
  dump(table: string): Promise<string[]>
  /** Opens the same database again, as a new process would. */
  reopen(): Database
  end(): Promise<void>
}

const dumpOf = (table: string) => `select whole_row::text as line from ${table} whole_row order by 1`

/** Uses the server in TEST_DATABASE_URL if there is one, and PGlite otherwise. */
export async function testDatabase(): Promise<TestDatabase> {
  const server = process.env.TEST_DATABASE_URL
  if (!server) {
    const lite = await PGlite.create()
    const keepOpen = (): Database => ({ ...pglite(lite), close: async () => {} })
    return {
      database: keepOpen(),
      exec: async (sql) => void (await lite.exec(sql)),
      dump: async (table) => (await lite.query<{ line: string }>(dumpOf(table))).rows.map((row) => row.line),
      reopen: keepOpen,
      end: () => lite.close(),
    }
  }
  const name = `agent_undo_test_${randomUUID().replaceAll('-', '')}`
  const admin = new pg.Client({ connectionString: server })
  await admin.connect()
  await admin.query(`create database ${name}`)
  const url = new URL(server)
  url.pathname = `/${name}`
  const other = new pg.Client({ connectionString: url.href })
  await other.connect()
  return {
    database: postgres(url.href),
    exec: async (sql) => void (await other.query(sql)),
    dump: async (table) => (await other.query<{ line: string }>(dumpOf(table))).rows.map((row) => row.line),
    reopen: () => postgres(url.href),
    end: async () => {
      await other.end()
      await admin.query(`drop database ${name} with (force)`)
      await admin.end()
    },
  }
}
