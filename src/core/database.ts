/** The little that Agent Undo needs from a Postgres driver. */
export interface Connection {
  /**
   * Runs one statement and returns every value as text. It must use the extended
   * protocol, because that is what makes Postgres reject two statements in one string.
   */
  query(sql: string, params?: unknown[]): Promise<Result>
}

export interface Result {
  columns: string[]
  rows: (string | null)[][]
}

export interface Database {
  /** Gives `work` a connection of its own. */
  connect<T>(work: (connection: Connection) => Promise<T>): Promise<T>
  close(): Promise<void>
}

export type Finish = 'commit' | 'rollback'

/** Runs `work` in a transaction. It rolls back unless `work` asks to commit. */
export async function transaction<T>(
  connection: Connection,
  begin: string,
  work: (finish: (how: Finish) => void) => Promise<T>,
): Promise<T> {
  let how = 'rollback' as Finish
  await connection.query(begin)
  try {
    const value = await work((next) => {
      how = next
    })
    await connection.query(how === 'commit' ? 'COMMIT' : 'ROLLBACK')
    return value
  } catch (error) {
    await connection.query('ROLLBACK').catch(() => {})
    throw error
  }
}

/** Reads a result as objects, for the queries Agent Undo writes itself. */
export async function select(
  connection: Connection,
  sql: string,
  params?: unknown[],
): Promise<Record<string, string | null>[]> {
  const { columns, rows } = await connection.query(sql, params)
  return rows.map((row) => Object.fromEntries(columns.map((name, i) => [name, row[i] ?? null])))
}

export const quote = (name: string) => `"${name.replaceAll('"', '""')}"`
export const qualified = (schema: string, table: string) => `${quote(schema)}.${quote(table)}`
export const readable = (schema: string, table: string) => (schema === 'public' ? table : `${schema}.${table}`)
