import pg from 'pg'
import type { Database } from '../core/database.ts'

/** Uses a Postgres server. */
export function postgres(url: string): Database {
  const pool = new pg.Pool({ connectionString: url, max: 2, application_name: 'agent-undo' })
  // A connection that drops while idle is replaced on the next query.
  pool.on('error', () => {})
  return {
    async connect(work) {
      const client = await pool.connect()
      let failure: Error | undefined
      const onError = (error: Error) => {
        failure = error
      }
      client.on('error', onError)
      try {
        return await work({
          async query(text, values) {
            const config = {
              text,
              values: values as unknown[],
              rowMode: 'array' as const,
              // Without this, a query with no values could hold several statements.
              queryMode: 'extended',
              types: { getTypeParser: () => (value: string) => value },
            }
            const result = await client.query<(string | null)[]>(config)
            return { columns: result.fields.map((field) => field.name), rows: result.rows }
          },
        })
      } finally {
        client.off('error', onError)
        client.release(failure)
      }
    },
    close: () => pool.end(),
  }
}
