import type { Connection, Database, Finish, Result } from './database.ts'
import { qualified, quote, readable, select, transaction } from './database.ts'
import { fingerprint } from './hash.ts'
import { install, TRIGGER, trackable, written } from './install.sql.ts'
import { classify, trimLead } from './sql.ts'
import type { Columns, DroppedTable, Preview, Row, RowChange, TableChange } from './types.ts'
import { UndoError } from './types.ts'

const WRITE = 'BEGIN ISOLATION LEVEL READ COMMITTED READ WRITE'
const ROWS_SHOWN = 200
const NOTHING: Columns = { names: [], rows: [], more: false }
const SQLSTATE = { readOnly: '25006', inexact: 'AU001', lockTimeout: '55P03' }
/** Two rows that can't both hold a value. */
const CLASHES = new Set(['23505', '23P01'])
/** Trouble that passes, such as a lost connection or a lock. The class is the first two characters. */
const PASSING = new Set(['08', '40', '53', '55', '57'])

export interface Previewed {
  preview: Preview
  size: number
  fingerprint: string
  result: Columns
}

export interface Applied {
  result: Columns
  /** What really happened, including the values that a preview can't know. */
  preview?: Preview
  size: number
}

export interface PostgresOptions {
  /** The most rows one change may touch. */
  maxRows?: number
  /** The most rows a read hands back. */
  maxRead?: number
}

/** Looks like the id of a real run, so that a statement can't tell a preview from the real thing. */
const rehearsalId = () => `${crypto.randomUUID().slice(0, 8)}-1`

/** What happened to one row from the start of a run to the end of it. */
interface NetChange {
  relation: string
  schema: string
  table: string
  key: string
  before: string | null
  after: string | null
}

interface Run {
  result: Result
  changes: NetChange[]
}

export class Postgres {
  readonly #database: Database
  readonly #maxRows: number
  readonly #maxRead: number

  constructor(database: Database, options: PostgresOptions = {}) {
    this.#database = database
    this.#maxRows = options.maxRows ?? 10_000
    this.#maxRead = options.maxRead ?? 500
  }

  /** Adds the `agent_undo` schema and a trigger on each table. Safe to run again. */
  async install(): Promise<{ tracked: string[]; untracked: string[] }> {
    return this.#database.connect(async (connection) => {
      const [counting] = await select(connection, "select current_setting('track_counts') as value")
      if (counting?.value !== 'on') {
        throw new UndoError(
          'failed',
          'This database has track_counts turned off. Agent Undo needs it to check that every change was recorded.',
        )
      }
      await transaction(connection, WRITE, async (finish) => {
        for (const statement of install) await connection.query(statement)
        finish('commit')
      })
      await this.#track(connection)
      const tables = await select(
        connection,
        `select n.nspname as schema, c.relname as name,
           exists (select 1 from pg_catalog.pg_trigger t where t.tgrelid = c.oid and t.tgname = $1)::text as tracked
         from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
         where c.relkind in ('r', 'p') and not c.relispartition and n.nspname not like 'pg\\_%'
           and n.nspname not in ('information_schema', 'agent_undo', 'agent_undo_trash')
         order by 1, 2`,
        [TRIGGER],
      )
      const names = (tracked: string) =>
        tables.filter((t) => t.tracked === tracked).map((t) => readable(t.schema!, t.name!))
      return { tracked: names('true'), untracked: names('false') }
    })
  }

  /** Runs a statement that only reads. Returns undefined if it turns out to write. */
  async read(sql: string): Promise<Columns | undefined> {
    if (classify(sql).kind === 'drop') return undefined
    return this.#database.connect(async (connection) => {
      try {
        const result = await transaction(connection, 'BEGIN READ ONLY', async () => {
          await this.#limits(connection)
          // A cursor stops a careless "select *" from loading a whole table.
          if (!/^(select|values|table)\b/i.test(trimLead(sql))) return connection.query(sql)
          await connection.query(`declare agent_undo_read no scroll cursor for ${sql}`)
          return connection.query(`fetch ${this.#maxRead + 1} from agent_undo_read`)
        })
        return this.#columns(result)
      } catch (error) {
        if (sqlState(error) === SQLSTATE.readOnly) return undefined
        throw friendly(error)
      } finally {
        await reset(connection)
      }
    })
  }

  /** Works out exactly what a statement would do, by doing it and rolling it back. */
  async preview(sql: string): Promise<Previewed> {
    const statement = classify(sql)
    return this.#database.connect(async (connection) => {
      try {
        if (statement.kind === 'drop') return await this.#previewDrop(connection, sql, statement)
        await this.#track(connection)
        // Two runs show which values are different every time, such as now().
        const first = await this.#attempt(connection, sql, rehearsalId())
        const second = await this.#attempt(connection, sql, rehearsalId(), ({ changes }) =>
          this.#rehearse(connection, changes),
        )
        const varies = varying(first.changes, second.changes)
        const stable = await fingerprintOf(first.changes, varies)
        if (stable !== (await fingerprintOf(second.changes, varies))) {
          throw new UndoError(
            'not-undoable',
            'This statement picks different rows each time it runs, so a preview would not match what happens. Name the rows in the WHERE clause.',
          )
        }
        return {
          preview: { kind: 'rows', tables: await this.#describe(connection, first.changes, varies) },
          size: first.changes.length,
          result: this.#columns(first.result),
          fingerprint: `${stable}:${JSON.stringify([...varies].sort())}`,
        }
      } catch (error) {
        throw friendly(error)
      } finally {
        await reset(connection)
      }
    })
  }

  /** Runs a statement for real, but only if it still does what the preview showed. */
  async apply(sql: string, expected: string, run: string): Promise<Applied> {
    const statement = classify(sql)
    return this.#database.connect(async (connection) => {
      try {
        if (statement.kind === 'drop') return await this.#applyDrop(connection, sql, statement, expected, run)
        await this.#track(connection)
        const varies = new Set<string>(JSON.parse(expected.slice(expected.indexOf(':') + 1)))
        let preview: Preview | undefined
        const { result, changes } = await this.#attempt(connection, sql, run, async (done, finish) => {
          if (!expected.startsWith(`${await fingerprintOf(done.changes, varies)}:`)) throw stale()
          if (varies.size) {
            preview = { kind: 'rows', tables: await this.#describe(connection, done.changes, new Set()) }
          }
          await connection.query('insert into agent_undo.run (id) values ($1)', [run])
          finish('commit')
        })
        return { result: this.#columns(result), size: changes.length, ...(preview && { preview }) }
      } catch (error) {
        throw friendly(error)
      } finally {
        await reset(connection)
      }
    })
  }

  /** Says whether a run was committed. This settles what happened after a crash. */
  async committed(run: string): Promise<boolean> {
    return this.#database.connect(async (connection) => {
      const rows = await select(connection, 'select id from agent_undo.run where id = $1', [run])
      return rows.length > 0
    })
  }

  /** Reverses a committed run. The reversal is recorded too, so it can be reversed in turn. */
  async undo(run: string, as: string): Promise<void> {
    return this.#database.connect(async (connection) => {
      try {
        const [record] = await select(connection, 'select dropped::text from agent_undo.run where id = $1', [run])
        if (!record) throw new UndoError('failed', 'The record of this change is no longer in the database.')
        if (record.dropped) return await this.#undoDrop(connection, JSON.parse(record.dropped), as)
        await this.#undoRows(connection, run, as)
      } catch (error) {
        throw friendly(error)
      } finally {
        await reset(connection)
      }
    })
  }

  /** Permanently deletes the history and dropped tables of these runs. */
  async forget(runs: string[]): Promise<void> {
    await this.#database.connect((connection) =>
      transaction(connection, WRITE, async (finish) => {
        const dropped = await select(
          connection,
          'select dropped::text from agent_undo.run where id = any($1::text[]) and dropped is not null',
          [runs],
        )
        const [trash] = await select(connection, "select to_regnamespace('agent_undo_trash')::text as found")
        for (const row of trash?.found ? dropped : []) {
          for (const table of JSON.parse(row.dropped!) as Trashed[]) {
            if (table.trash)
              await connection.query(`drop table if exists ${qualified('agent_undo_trash', table.trash)}`)
          }
        }
        await connection.query('delete from agent_undo.change where run = any($1::text[])', [runs])
        await connection.query('delete from agent_undo.run where id = any($1::text[])', [runs])
        finish('commit')
      }),
    )
  }

  close(): Promise<void> {
    return this.#database.close()
  }

  /** Puts the trigger on tables that are new, or whose primary key has changed. */
  async #track(connection: Connection): Promise<void> {
    const tables = await select(connection, trackable)
    for (const { schema, name, key, args } of tables) {
      const columns = JSON.parse(key!) as string[]
      const wanted = columns.map((column) => `${hex(column)}00`).join('')
      if (args === wanted) continue
      const table = qualified(schema!, name!)
      await transaction(connection, WRITE, async (finish) => {
        await connection.query("set local lock_timeout = '5s'")
        if (args !== null) await connection.query(`drop trigger ${quote(TRIGGER)} on ${table}`)
        await connection.query(
          `create trigger ${quote(TRIGGER)} after insert or update or delete on ${table} for each row
           when (nullif(current_setting('agent_undo.run', true), '') is not null)
           execute function agent_undo.capture(${columns.map(literal).join(', ')})`,
        )
        finish('commit')
      }).catch((error) => {
        // Someone else's table. Writes to it are refused later, when nothing gets recorded.
        if (sqlState(error) !== '42501') throw error
      })
    }
  }

  /** Runs a statement with recording on. It is rolled back unless `then` asks to commit. */
  async #attempt(
    connection: Connection,
    sql: string,
    run: string,
    then?: (done: Run, finish: (how: Finish) => void) => Promise<void>,
  ): Promise<Run> {
    return transaction(connection, WRITE, async (finish) => {
      await this.#limits(connection)
      const before = await counts(connection)
      await connection.query("select set_config('agent_undo.run', $1, true)", [run])
      const result = await connection.query(sql)
      await connection.query('set constraints all immediate')
      const changes = await this.#recorded(connection, run, before)
      await connection.query("select set_config('agent_undo.run', '', true)")
      await then?.({ result, changes }, finish)
      return { result, changes }
    })
  }

  /**
   * Reads back what was recorded and compares it with what Postgres counted. If
   * anything was written that the record does not hold, the change can't be undone.
   */
  async #recorded(connection: Connection, run: string, before: Map<string, Count>): Promise<NetChange[]> {
    const after = await counts(connection)
    const recorded = new Map(
      (
        await select(
          connection,
          'select relation::text, count(*)::text as total from agent_undo.change where run = $1 group by 1',
          [run],
        )
      ).map((row) => [row.relation!, Number(row.total)]),
    )
    const total = [...recorded.values()].reduce((sum, count) => sum + count, 0)
    // The count is only worth something if it was running, so check that it saw the record being written.
    const [log] = [...after].filter(([, now]) => now.schema === 'agent_undo' && now.name === 'change')
    if ((log ? log[1].total - (before.get(log[0])?.total ?? 0) : 0) !== total) {
      throw new UndoError('not-undoable', "This statement changes Agent Undo's own records, so it was not run.")
    }
    const [foreign] = await select(
      connection,
      `select n.nspname as schema, c.relname as name
       from pg_catalog.pg_locks l
       join pg_catalog.pg_class c on c.oid = l.relation
       join pg_catalog.pg_namespace n on n.oid = c.relnamespace
       where l.pid = pg_backend_pid() and l.mode = 'RowExclusiveLock' and c.relkind = 'f' limit 1`,
    )
    if (foreign) {
      throw new UndoError(
        'not-undoable',
        `This would change ${readable(foreign.schema!, foreign.name!)}, which is kept in another database, so Agent Undo can't record it.`,
      )
    }
    for (const [relation, now] of after) {
      const was = before.get(relation)
      const count = now.total - (was?.total ?? 0)
      if (count === 0) continue
      if (now.schema === 'agent_undo') {
        if (now.name === 'change' && now.rewritten === (was?.rewritten ?? 0) && count === total) continue
        throw new UndoError('not-undoable', "This statement changes Agent Undo's own records, so it was not run.")
      }
      if (now.schema === 'pg_catalog') {
        throw new UndoError(
          'not-undoable',
          'This statement changes the structure of the database, which Agent Undo can only undo for DROP TABLE.',
        )
      }
      if (count !== (recorded.get(relation) ?? 0)) {
        const table = readable(now.schema, now.name)
        throw new UndoError(
          'not-undoable',
          `This would change ${table}, which Agent Undo can't record. The usual reason is that the table has no primary key.`,
        )
      }
    }
    if (total > this.#maxRows) {
      throw new UndoError(
        'not-undoable',
        `This would change ${total.toLocaleString('en')} rows. The limit is ${this.#maxRows.toLocaleString('en')} at a time.`,
      )
    }
    return this.#net(connection, run)
  }

  async #net(connection: Connection, run: string): Promise<NetChange[]> {
    const rows = await select(
      connection,
      `select relation::text, table_schema, table_name, key_before, key_after, before::text, after::text
       from agent_undo.change where run = $1 order by id`,
      [run],
    )
    return net(rows)
  }

  async #describe(connection: Connection, changes: NetChange[], varies: Set<string>): Promise<TableChange[]> {
    const tables: TableChange[] = []
    for (const group of byTable(changes)) {
      const { schema, table } = group[0]!
      const shown = group.slice(0, ROWS_SHOWN)
      const cells = await toCells(
        connection,
        shown.flatMap((change) => [change.before, change.after]),
      )
      const name = readable(schema, table)
      const count = (op: RowChange['op']) => group.filter((change) => operation(change) === op).length
      const [key] = await select(connection, `${trackable} and n.nspname = $1 and c.relname = $2`, [schema, table])
      tables.push({
        table: name,
        key: JSON.parse(key?.key ?? '[]'),
        inserted: count('insert'),
        updated: count('update'),
        deleted: count('delete'),
        rows: shown.map((change, i) => ({
          op: operation(change),
          ...(cells[i * 2] && { before: cells[i * 2]! }),
          ...(cells[i * 2 + 1] && { after: cells[i * 2 + 1]! }),
        })),
        more: group.length - shown.length,
        varies: [...varies].map((entry) => JSON.parse(entry)).flatMap(([t, c]) => (t === name ? [c as string] : [])),
      })
    }
    return tables
  }

  async #undoRows(connection: Connection, run: string, as: string): Promise<void> {
    const changes = await this.#net(connection, run)
    await transaction(connection, WRITE, async (finish) => {
      await this.#limits(connection)
      await sameSettings(connection)
      const groups = await inOrder(connection, byTable(changes))
      const plans: TablePlan[] = []
      for (const group of groups) {
        const { schema, table } = group[0]!
        // Nothing else can write to these tables until the undo is finished.
        await connection.query(`lock table ${qualified(schema, table)} in share row exclusive mode`).catch((error) => {
          if (sqlState(error) !== '42P01') throw error
          throw new UndoError('changed-since', `The table ${readable(schema, table)} no longer exists.`)
        })
        plans.push(await plan(connection, group))
      }
      const conflicts: string[] = []
      for (const item of plans) conflicts.push(...(await differences(connection, item)))
      if (conflicts.length) throw conflict(conflicts)

      if (!(await this.#putBack(connection, plans, changes, as))) {
        throw new UndoError(
          'changed-since',
          'Putting these rows back would also change other rows, because newer data now depends on them. Nothing was changed.',
        )
      }
      await connection.query('insert into agent_undo.run (id) values ($1)', [as])
      finish('commit')
    })
  }

  /** Puts the old rows back. Returns whether the result is exactly how things were. */
  async #putBack(connection: Connection, plans: TablePlan[], changes: NetChange[], as: string): Promise<boolean> {
    const paused = await pauseTriggers(connection, plans)
    await connection.query("select set_config('agent_undo.run', $1, true)", [as])
    await restore(connection, plans)
    await connection.query("select set_config('agent_undo.run', '', true)")
    await resumeTriggers(connection, paused)
    // The undo was recorded like any other change, so check it against the original.
    return mirrors(await this.#net(connection, as), changes)
  }

  /** Undoes a change that is about to be rolled back, because nobody should approve one that can't be undone. */
  async #rehearse(connection: Connection, changes: NetChange[]): Promise<void> {
    if (!changes.length) return
    let why = 'Other rows would change too.'
    try {
      await sameSettings(connection)
      const plans: TablePlan[] = []
      for (const group of await inOrder(connection, byTable(changes))) plans.push(await plan(connection, group))
      if (await this.#putBack(connection, plans, changes, rehearsalId())) return
    } catch (error) {
      const state = sqlState(error)
      if (!state || PASSING.has(state.slice(0, 2))) throw error
      why = `Postgres said: ${(error as Error).message}`
    }
    throw new UndoError(
      'not-undoable',
      `Agent Undo tried this and could not put the rows back afterwards, so it won't run it. ${why}`,
    )
  }

  async #previewDrop(connection: Connection, sql: string, statement: Drop): Promise<Previewed> {
    return transaction(connection, WRITE, async () => {
      await this.#limits(connection)
      const found = await this.#droppable(connection, statement)
      const tables: DroppedTable[] = []
      for (const { schema, name, rowCount } of found) {
        const sample = await connection.query(`select to_json(t.*)::text from ${qualified(schema, name)} t limit 8`)
        const rows = await toCells(
          connection,
          sample.rows.map((row) => row[0]!),
        )
        tables.push({ table: readable(schema, name), rowCount, rows: rows as Row[] })
      }
      // Postgres decides whether the drop is allowed. The rollback puts the tables back.
      await connection.query(sql)
      return {
        preview: { kind: 'drop', tables },
        size: tables.length,
        result: NOTHING,
        fingerprint: await fingerprint(found),
      }
    })
  }

  /** Moves the tables out of the way instead of dropping them, indexes and all. */
  async #applyDrop(
    connection: Connection,
    sql: string,
    statement: Drop,
    expected: string,
    run: string,
  ): Promise<Applied> {
    return transaction(connection, WRITE, async (finish) => {
      await this.#limits(connection)
      const found = await this.#droppable(connection, statement)
      if ((await fingerprint(found)) !== expected) throw stale()
      await connection.query('savepoint before_drop')
      await connection.query(sql)
      await connection.query('rollback to savepoint before_drop')
      await connection.query('create schema if not exists agent_undo_trash')
      const trashed: Trashed[] = []
      for (const [i, { schema, name }] of found.entries()) {
        const trash = `${run}/${i + 1}`
        await move(connection, schema, name, 'agent_undo_trash', trash)
        trashed.push({ schema, name, trash })
      }
      await connection.query('insert into agent_undo.run (id, dropped) values ($1, $2::json)', [
        run,
        JSON.stringify(trashed),
      ])
      finish('commit')
      return { result: NOTHING, size: found.length }
    })
  }

  async #undoDrop(connection: Connection, tables: Trashed[], as: string): Promise<void> {
    await transaction(connection, WRITE, async (finish) => {
      await this.#limits(connection)
      const reversed: Trashed[] = []
      for (const { schema, name, trash, back } of tables) {
        if (back) {
          // Reversing an undo: the table goes back in the trash.
          const [table] = await select(connection, 'select to_regclass($1)::oid::text as relation', [
            qualified(schema, name),
          ])
          if (!table?.relation)
            throw new UndoError('changed-since', `The table ${readable(schema, name)} no longer exists.`)
          await move(connection, schema, name, 'agent_undo_trash', back)
          reversed.push({ schema, name, trash: back })
          continue
        }
        const [taken] = await select(connection, 'select to_regclass($1)::text as found', [qualified(schema, name)])
        if (taken?.found) {
          throw new UndoError(
            'changed-since',
            `A new table called ${readable(schema, name)} exists now. Rename it first, then undo.`,
          )
        }
        await move(connection, 'agent_undo_trash', trash!, schema, name)
        reversed.push({ schema, name, back: trash! })
      }
      await connection.query('insert into agent_undo.run (id, dropped) values ($1, $2::json)', [
        as,
        JSON.stringify(reversed),
      ])
      finish('commit')
    })
  }

  async #droppable(connection: Connection, { names }: Drop): Promise<Droppable[]> {
    const found: Droppable[] = []
    for (const name of names) {
      const [table] = await select(
        connection,
        `select c.oid::text as relation, n.nspname as schema, c.relname as name, c.relkind as kind,
           (c.relispartition or exists (select 1 from pg_catalog.pg_inherits i where i.inhparent = c.oid))::text as family
         from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace where c.oid = to_regclass($1)`,
        [name],
      )
      if (!table) continue
      const label = readable(table.schema!, table.name!)
      if (
        table.kind !== 'r' ||
        table.family === 'true' ||
        table.schema!.startsWith('agent_undo') ||
        table.schema === 'pg_catalog'
      ) {
        throw new UndoError(
          'not-undoable',
          `Agent Undo can't undo dropping ${label}, because it isn't an ordinary table.`,
        )
      }
      const [count] = await select(
        connection,
        `select count(*)::text as total from ${qualified(table.schema!, table.name!)}`,
      )
      found.push({
        relation: table.relation!,
        schema: table.schema!,
        name: table.name!,
        rowCount: Number(count!.total),
      })
    }
    return found
  }

  async #limits(connection: Connection): Promise<void> {
    await connection.query("set local lock_timeout = '5s'")
    await connection.query("set local statement_timeout = '30s'")
  }

  #columns({ columns, rows }: Result): Columns {
    return {
      names: columns,
      rows: rows
        .slice(0, this.#maxRead)
        .map((row) => Object.fromEntries(columns.map((name, i) => [name, row[i] ?? null]))),
      more: rows.length > this.#maxRead,
    }
  }
}

type Drop = Extract<ReturnType<typeof classify>, { kind: 'drop' }>
interface Droppable {
  relation: string
  schema: string
  name: string
  rowCount: number
}
/** A dropped table is in the trash. After an undo, `back` is where it would return to. */
interface Trashed {
  schema: string
  name: string
  trash?: string
  back?: string
}
interface Count {
  schema: string
  name: string
  total: number
  rewritten: number
}
interface TablePlan {
  schema: string
  table: string
  name: string
  key: string[]
  /** Columns that can be written when a row is inserted, and when it is updated. */
  insertable: string[]
  updatable: string[]
  changes: NetChange[]
}
interface PausedTrigger {
  table: string
  name: string
  mode: string
}

async function counts(connection: Connection): Promise<Map<string, Count>> {
  const rows = await select(connection, written)
  return new Map(
    rows.map((row) => [
      row.relation!,
      { schema: row.schema!, name: row.name!, total: Number(row.total), rewritten: Number(row.rewritten) },
    ]),
  )
}

/**
 * Boils the record down to one change per row. A statement can touch a row more than
 * once through triggers and cascades, and those are not always recorded in order. So
 * this pairs up the states instead: any state that is both left and arrived at is a
 * step in between, and what remains is where the row started and where it ended.
 */
function net(rows: Record<string, string | null>[]): NetChange[] {
  interface Trail {
    first: NetChange
    states: Map<string | null, number>
  }
  const trails = new Map<string, Trail>()
  const step = (row: Record<string, string | null>, key: string, before: string | null, after: string | null) => {
    const id = `${row.relation} ${key}`
    let trail = trails.get(id)
    if (!trail) {
      const first = { relation: row.relation!, schema: row.table_schema!, table: row.table_name!, key, before, after }
      trail = { first, states: new Map() }
      trails.set(id, trail)
    }
    trail.states.set(before, (trail.states.get(before) ?? 0) + 1)
    trail.states.set(after, (trail.states.get(after) ?? 0) - 1)
  }
  for (const row of rows) {
    const { key_before: from, key_after: to, before = null, after = null } = row
    if (from != null && to != null && from !== to) {
      step(row, from, before, null)
      step(row, to, null, after)
    } else step(row, (from ?? to)!, before, after)
  }
  const changes: NetChange[] = []
  for (const { first, states } of trails.values()) {
    const start = [...states].find(([, count]) => count > 0)
    const end = [...states].find(([, count]) => count < 0)
    if (start && end) changes.push({ ...first, before: start[0], after: end[0] })
  }
  return changes
}

const operation = (change: NetChange): RowChange['op'] =>
  change.before === null ? 'insert' : change.after === null ? 'delete' : 'update'

function byTable(changes: NetChange[]): NetChange[][] {
  const groups = new Map<string, NetChange[]>()
  for (const change of changes) {
    const group = groups.get(change.relation)
    if (group) group.push(change)
    else groups.set(change.relation, [change])
  }
  return [...groups.values()]
}

/** Splits a row's JSON into its fields without touching the values. */
function fields(json: string): Map<string, string> {
  const result = new Map<string, string>()
  let i = 1
  const string = () => {
    const start = i++
    while (json[i] !== '"') i += json[i] === '\\' ? 2 : 1
    return json.slice(start, ++i)
  }
  while (json[i] === '"') {
    const name = JSON.parse(string()) as string
    const start = ++i
    let depth = 0
    while (i < json.length) {
      const c = json[i]!
      if (c === '"') {
        string()
        continue
      }
      if (c === '{' || c === '[') depth++
      else if (c === '}' || c === ']') {
        if (depth === 0) break
        depth--
      } else if (c === ',' && depth === 0) break
      i++
    }
    result.set(name, json.slice(start, i))
    i++
  }
  return result
}

/** Finds the columns whose new values differ between two runs of the same statement. */
function varying(first: NetChange[], second: NetChange[]): Set<string> {
  const varies = new Set<string>()
  if (first.length !== second.length) return varies
  // Rows that exist are matched by key. New rows may get a new key each time, so by order.
  const existing = new Map(second.filter((c) => c.before !== null).map((c) => [`${c.relation} ${c.key}`, c]))
  const created = second.filter((c) => c.before === null)
  for (const change of first) {
    const other = change.before === null ? created.shift() : existing.get(`${change.relation} ${change.key}`)
    if (!other?.after || !change.after || other.relation !== change.relation || other.after === change.after) continue
    const values = fields(other.after)
    for (const [column, value] of fields(change.after)) {
      if (values.get(column) !== value) varies.add(JSON.stringify([readable(change.schema, change.table), column]))
    }
  }
  return varies
}

async function fingerprintOf(changes: NetChange[], varies: Set<string>): Promise<string> {
  const lines = changes.map(({ relation, schema, table, before, after }) => {
    const name = readable(schema, table)
    const kept = after && [...fields(after)].filter(([column]) => !varies.has(JSON.stringify([name, column])))
    return JSON.stringify([relation, before, kept])
  })
  return fingerprint(lines.sort())
}

/** Turns rows of JSON into cells, letting Postgres do the unquoting. */
async function toCells(connection: Connection, rows: (string | null)[]): Promise<(Row | undefined)[]> {
  if (!rows.length) return []
  const { rows: found } = await connection.query(
    `select (select json_object_agg(key, value) from json_each_text(j::json))::text
     from unnest($1::text[]) with ordinality as r(j, i) order by i`,
    [rows],
  )
  return found.map(([text]) => (text ? (JSON.parse(text) as Row) : undefined))
}

async function plan(connection: Connection, changes: NetChange[]): Promise<TablePlan> {
  const { schema, table, relation } = changes[0]!
  const columns = await select(
    connection,
    `select a.attname as name, a.attgenerated <> '' as generated, a.attidentity = 'a' as identity,
       coalesce(a.attnum = any(x.indkey::int2[]), false) as key
     from pg_catalog.pg_attribute a
     left join pg_catalog.pg_index x on x.indrelid = a.attrelid and x.indisprimary
     where a.attrelid = $1::text::oid and a.attnum > 0 and not a.attisdropped order by a.attnum`,
    [relation],
  )
  const names = columns.map((column) => column.name!)
  const then = [...fields((changes[0]!.before ?? changes[0]!.after)!).keys()]
  if (names.join('\0') !== then.join('\0')) {
    throw new UndoError(
      'changed-since',
      `The columns of ${readable(schema, table)} have changed since, so its old rows no longer fit.`,
    )
  }
  const is = (value: string | null | undefined) => value === 't' || value === 'true'
  const [key] = await select(connection, `${trackable} and c.oid = $1::text::oid`, [relation])
  return {
    schema,
    table,
    name: readable(schema, table),
    // A partition is not listed by itself, so fall back to its own primary key columns.
    key: key ? JSON.parse(key.key!) : columns.filter((c) => is(c.key)).map((c) => c.name!),
    insertable: columns.filter((c) => !is(c.generated)).map((c) => c.name!),
    updatable: columns.filter((c) => !is(c.generated) && !is(c.identity) && !is(c.key)).map((c) => c.name!),
    changes,
  }
}

/** The rows of `j`, rebuilt as rows of the table. */
const rebuilt = (item: TablePlan) =>
  `unnest($1::text[]) with ordinality as input(j, i)
   cross join lateral json_populate_record(null::${qualified(item.schema, item.table)}, input.j::json) as r`
const sameKey = (item: TablePlan) => item.key.map((column) => `t.${quote(column)} = r.${quote(column)}`).join(' and ')

/** Lists the rows that are no longer the way the change left them. */
async function differences(connection: Connection, item: TablePlan): Promise<string[]> {
  const rows = await select(
    connection,
    `select input.i::text as i, to_json(t.*)::text as now
     from ${rebuilt(item)} left join ${qualified(item.schema, item.table)} t on ${sameKey(item)}
     order by input.i`,
    [item.changes.map((change) => change.after ?? change.before)],
  )
  return item.changes.flatMap((change, i) => {
    const now = rows[i]?.now ?? null
    if (now === change.after) return []
    const what = now === null ? 'was deleted' : change.after === null ? 'was added again' : 'was changed'
    return [`${item.name} ${(JSON.parse(change.key) as string[]).join(', ')} ${what}`]
  })
}

/** Orders tables so that each comes after the tables it refers to. */
async function inOrder(connection: Connection, groups: NetChange[][]): Promise<NetChange[][]> {
  const links = await select(
    connection,
    "select distinct conrelid::text as child, confrelid::text as parent from pg_catalog.pg_constraint where contype = 'f'",
  )
  const left = new Map(groups.map((group) => [group[0]!.relation, group]))
  const ordered: NetChange[][] = []
  while (left.size) {
    const free = [...left.keys()].filter(
      (id) => !links.some((l) => l.child === id && l.parent !== id && left.has(l.parent!)),
    )
    // Tables that refer to each other in a circle go in any order. Postgres has the last word.
    for (const id of free.length ? free : [...left.keys()]) {
      ordered.push(left.get(id)!)
      left.delete(id)
    }
  }
  return ordered
}

async function restore(connection: Connection, plans: TablePlan[]): Promise<void> {
  const insert = async () => {
    for (const item of plans) {
      const rows = item.changes.filter((c) => c.after === null).map((c) => c.before)
      if (!rows.length) continue
      const columns = item.insertable.map(quote)
      await connection.query(
        `insert into ${qualified(item.schema, item.table)} (${columns.join(', ')}) overriding system value
         select ${columns.map((column) => `r.${column}`).join(', ')} from ${rebuilt(item)}`,
        [rows],
      )
    }
  }
  const update = async (oneByOne = false) => {
    for (const item of plans) {
      const rows = item.changes.filter((c) => c.before !== null && c.after !== null).map((c) => c.before)
      if (!rows.length || !item.updatable.length) continue
      const set = item.updatable.map((column) => `${quote(column)} = r.${quote(column)}`).join(', ')
      const sql = `update ${qualified(item.schema, item.table)} t set ${set} from ${rebuilt(item)} where ${sameKey(item)}`
      // Values that moved along by one can only go back in the opposite order.
      for (const batch of oneByOne ? rows.reverse().map((row) => [row]) : [rows]) await connection.query(sql, [batch])
    }
  }
  const remove = async () => {
    for (const item of [...plans].reverse()) {
      const rows = item.changes.filter((c) => c.before === null).map((c) => c.after)
      if (!rows.length) continue
      await connection.query(
        `delete from ${qualified(item.schema, item.table)} t using ${rebuilt(item)} where ${sameKey(item)}`,
        [rows],
      )
    }
  }
  // Parents first, so that foreign keys hold. If an old row clashes with a new one over
  // a unique value, the later orders clear the way for it first.
  const orders = [
    [insert, update, remove],
    [remove, insert, update],
    [remove, () => update(true), insert],
  ]
  let clash: unknown
  for (const order of orders) {
    await connection.query('savepoint before_restore')
    try {
      for (const step of order) await step()
      await connection.query('set constraints all immediate')
      return
    } catch (error) {
      if (!CLASHES.has(sqlState(error) ?? '')) throw error
      clash ??= error
      await connection.query('rollback to savepoint before_restore')
    }
  }
  throw clash
}

/** The same settings the trigger uses, so that rows compare as equal. */
async function sameSettings(connection: Connection): Promise<void> {
  for (const setting of [
    "timezone = 'UTC'",
    "datestyle = 'ISO, YMD'",
    "intervalstyle = 'postgres'",
    "bytea_output = 'hex'",
    'extra_float_digits = 1',
  ]) {
    await connection.query(`set local ${setting}`)
  }
}

/**
 * Other triggers would react to the undo, for example by stamping updated_at again.
 * Their effects are already part of the record, so they stay quiet for this transaction.
 */
async function pauseTriggers(connection: Connection, plans: TablePlan[]): Promise<PausedTrigger[]> {
  const paused: PausedTrigger[] = []
  for (const item of plans) {
    const triggers = await select(
      connection,
      `select t.tgname as name, t.tgenabled as mode from pg_catalog.pg_trigger t
       where t.tgrelid = $1::text::oid and not t.tgisinternal and t.tgenabled <> 'D' and t.tgname <> $2`,
      [item.changes[0]!.relation, TRIGGER],
    )
    for (const { name, mode } of triggers) {
      const table = qualified(item.schema, item.table)
      await connection.query(`alter table ${table} disable trigger ${quote(name!)}`)
      paused.push({ table, name: name!, mode: mode! })
    }
  }
  return paused
}

async function resumeTriggers(connection: Connection, paused: PausedTrigger[]): Promise<void> {
  const how: Record<string, string> = { O: 'enable', R: 'enable replica', A: 'enable always' }
  for (const { table, name, mode } of paused) {
    await connection.query(`alter table ${table} ${how[mode]} trigger ${quote(name)}`)
  }
}

/** True if `undone` is exactly `original` backwards. */
function mirrors(undone: NetChange[], original: NetChange[]): boolean {
  const line = (c: NetChange, from: string | null, to: string | null) => JSON.stringify([c.relation, c.key, from, to])
  const wanted = new Set(original.map((c) => line(c, c.after, c.before)))
  return undone.length === wanted.size && undone.every((c) => wanted.has(line(c, c.before, c.after)))
}

async function move(connection: Connection, schema: string, name: string, toSchema: string, toName: string) {
  // Renamed in two steps, so neither schema ever holds a clashing name.
  if (toSchema === 'agent_undo_trash') {
    await connection.query(`alter table ${qualified(schema, name)} rename to ${quote(toName)}`)
    await connection.query(`alter table ${qualified(schema, toName)} set schema ${quote(toSchema)}`)
  } else {
    await connection.query(`alter table ${qualified(schema, name)} set schema ${quote(toSchema)}`)
    await connection.query(`alter table ${qualified(toSchema, name)} rename to ${quote(toName)}`)
  }
}

/** Clears anything a statement may have set, such as a different search_path. */
async function reset(connection: Connection): Promise<void> {
  await connection.query('discard all').catch(() => {})
}

const stale = () =>
  new UndoError(
    'changed-since-preview',
    'The data changed after the preview, so nothing was run. Here is a new preview to check.',
  )

function conflict(items: string[]): UndoError {
  const count = items.length === 1 ? '1 row has' : `${items.length} rows have`
  return new UndoError(
    'changed-since',
    `${count} changed since, and undoing would overwrite that. Nothing was changed.`,
    items.slice(0, 20),
  )
}

function sqlState(error: unknown): string | undefined {
  return (error as { code?: string } | undefined)?.code
}

/** Rewrites the errors that Agent Undo causes itself. Postgres's own messages are passed on. */
function friendly(error: unknown): UndoError {
  if (error instanceof UndoError) return error
  const message = error instanceof Error ? error.message : String(error)
  if (sqlState(error) === SQLSTATE.inexact) {
    return new UndoError(
      'not-undoable',
      `A row in ${message} holds a value that can't be recorded exactly, so this can't be undone.`,
    )
  }
  if (sqlState(error) === SQLSTATE.lockTimeout) {
    return new UndoError('failed', 'Something else is using these rows. Nothing was changed. Try again in a moment.')
  }
  return new UndoError('failed', message)
}

const literal = (text: string) => `'${text.replaceAll("'", "''")}'`
const hex = (text: string) => [...new TextEncoder().encode(text)].map((b) => b.toString(16).padStart(2, '0')).join('')
