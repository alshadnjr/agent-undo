import type { PGliteInterface } from '@electric-sql/pglite'
import type { Connection, Database } from './database.ts'

/** Hands every value back as the text Postgres sent. */
const asText = new Proxy({}, { get: () => (value: string) => value, has: () => true })

/** Uses PGlite, which is Postgres compiled to run inside Node or a browser. */
export function pglite(database: PGliteInterface): Database {
  const connection: Connection = {
    async query(sql, params) {
      const result = await database.query<(string | null)[]>(sql, params as unknown[], {
        rowMode: 'array',
        parsers: asText,
      })
      return { columns: result.fields.map((field) => field.name), rows: result.rows }
    },
  }
  return { connect: (work) => work(connection), close: () => database.close() }
}
