import { UndoError } from './types.ts'

/** Statements that only change rows, or only read. Everything else is turned down. */
const ALLOWED = new Set(['SELECT', 'WITH', 'VALUES', 'TABLE', 'SHOW', 'EXPLAIN', 'INSERT', 'UPDATE', 'DELETE', 'MERGE'])

/** Real commands that are turned down. Any other word is a typo. */
const KNOWN = new Set(
  `ABORT ALTER ANALYZE BEGIN CALL CHECKPOINT CLOSE CLUSTER COMMENT COMMIT COPY CREATE DEALLOCATE DECLARE DISCARD DO DROP
   END EXECUTE FETCH GRANT IMPORT LISTEN LOAD LOCK MOVE NOTIFY PREPARE REASSIGN REFRESH REINDEX RELEASE REPACK RESET REVOKE
   ROLLBACK SAVEPOINT SECURITY SET START TRUNCATE UNLISTEN VACUUM WAIT`.split(/\s+/),
)

const ADVICE: Record<string, string> = {
  TRUNCATE: 'Use DELETE without a WHERE instead. It empties the table too, and it can be undone.',
  DROP: 'Only DROP TABLE can be undone, one or more tables at a time and without CASCADE.',
  BEGIN: 'Send each statement by itself. Agent Undo runs each one in its own transaction.',
  START: 'Send each statement by itself. Agent Undo runs each one in its own transaction.',
  COMMIT: 'There is no transaction to commit. Agent Undo commits a change once it is approved.',
  ROLLBACK: 'There is no transaction to roll back. Ask for the change to be undone instead.',
}

/**
 * Functions that ship with Postgres and do something a rollback does not take back, or
 * that would get around the record. A preview runs the statement, so these are turned
 * down before anything runs.
 */
const FORBIDDEN: [RegExp, string][] = [
  [/\bsetval\b/i, 'no rollback puts a sequence back'],
  [/\bset_config\b|\bupdate\b[\s\S]*\bpg_settings\b/i, 'it could switch off the checks'],
  // These run SQL that is hidden inside a string.
  [
    /\b(?:query_to_xml\w*|cursor_to_xml\w*|ts_stat|ts_rewrite|crosstab\w*|connectby|xpath_table|dblink\w*)\b/i,
    'it runs other SQL that could not be checked',
  ],
  [
    /\b(?:pg_read_\w+|pg_ls_\w+|pg_stat_file|pg_file_\w+|lo_import|lo_export)\b/i,
    "it reaches files on the database's computer",
  ],
  [
    /\b(?:pg_terminate_backend|pg_cancel_backend|pg_(?:try_)?advisory_\w+|pg_notify|pg_reload_conf|pg_rotate_logfile|pg_promote|pg_switch_wal|pg_wal_replay_\w+|pg_(?:start|stop)_backup|pg_backup_\w+|pg_create_\w+|pg_drop_\w+|pg_copy_\w+_slot|pg_sync_\w+|pg_replication_origin_\w+|pg_replication_slot_advance|pg_logical_\w+|pg_stat_\w*reset\w*|pg_(?:restore|clear)_\w+_stats?|pg_import_\w+)\b/i,
    'it affects more than the rows in your tables',
  ],
]

/**
 * Looks for forbidden names anywhere in the text, even in strings and comments. That
 * sometimes turns down a harmless statement, but leaves no clever quoting to get past.
 */
function forbid(text: string): void {
  if (/\bagent_undo/i.test(text)) {
    throw new UndoError('not-undoable', "This statement uses Agent Undo's own records, so it was not run.")
  }
  // U&"set\0076al" is another way to write setval.
  if (/u&"/i.test(text)) {
    throw new UndoError('not-undoable', 'Agent Undo does not run names written as U&"...". Write the name out instead.')
  }
  for (const [pattern, why] of FORBIDDEN) {
    const found = pattern.exec(text)?.[0].split(/\s/).at(-1)
    if (found) throw new UndoError('not-undoable', `Agent Undo won't run a statement with ${found}, because ${why}.`)
  }
}

/** Returns the statement without leading comments and blanks. */
export function trimLead(sql: string): string {
  let rest = sql
  for (;;) {
    rest = rest.trimStart()
    if (rest.startsWith('--')) {
      const end = rest.indexOf('\n')
      rest = end < 0 ? '' : rest.slice(end + 1)
    } else if (rest.startsWith('/*')) {
      // Postgres comments nest.
      let depth = 0
      let i = 0
      do {
        if (rest.startsWith('/*', i)) {
          depth++
          i += 2
        } else if (rest.startsWith('*/', i)) {
          depth--
          i += 2
        } else i++
      } while (depth > 0 && i < rest.length)
      rest = rest.slice(i)
    } else return rest
  }
}

export type Statement = { kind: 'query' } | { kind: 'drop'; names: string[]; ifExists: boolean }

/**
 * A first look at a statement. Which kind it is only matters for clear messages: Postgres
 * itself says whether a statement reads or writes, and counts every row it touches. What
 * Postgres can't roll back or count is turned down here.
 */
export function classify(sql: string): Statement {
  const text = trimLead(sql)
  const word = /^\(*\s*([a-z]+)/i.exec(text)?.[1]?.toUpperCase()
  if (!word) throw new UndoError('failed', 'There is no SQL statement here.')
  if (word === 'DROP') {
    const drop = parseDrop(text)
    if (drop) return drop
  }
  if (ALLOWED.has(word)) {
    forbid(text)
    return { kind: 'query' }
  }
  if (!KNOWN.has(word)) throw new UndoError('failed', `"${word}" is not an SQL command.`)
  throw new UndoError(
    'not-undoable',
    `Agent Undo can't undo ${word}, so it won't run it. ${ADVICE[word] ?? 'It handles SELECT, INSERT, UPDATE, DELETE, MERGE and DROP TABLE.'}`,
  )
}

function parseDrop(text: string): Statement | undefined {
  const name = String.raw`(?:"(?:[^"]|"")+"|[a-z_\u0080-\uffff][\w$\u0080-\uffff]*)`
  const full = String.raw`${name}(?:\s*\.\s*${name})?`
  const pattern = new RegExp(
    String.raw`^drop\s+table\s+(if\s+exists\s+)?(${full}(?:\s*,\s*${full})*)(?:\s+restrict)?\s*;?\s*$`,
    'iu',
  )
  const match = pattern.exec(text)
  if (!match?.[2]) return undefined
  const names = match[2].match(new RegExp(full, 'giu')) ?? []
  // "DROP TABLE orders CASCADE" does not match, but a table can be called cascade.
  return { kind: 'drop', names, ifExists: Boolean(match[1]) }
}
