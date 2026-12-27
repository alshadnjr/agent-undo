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
 * A first look at a statement. This is for clear messages, not for safety: Postgres
 * itself says whether a statement reads or writes, and counts every row it touches.
 */
export function classify(sql: string): Statement {
  const text = trimLead(sql)
  const word = /^\(*\s*([a-z]+)/i.exec(text)?.[1]?.toUpperCase()
  if (!word) throw new UndoError('failed', 'There is no SQL statement here.')
  if (word === 'DROP') {
    const drop = parseDrop(text)
    if (drop) return drop
  }
  // Postgres never rolls a sequence back, so even a preview of this would last.
  if (/\bsetval\s*\(/i.test(text)) {
    throw new UndoError('not-undoable', "Agent Undo can't undo setval, so it won't run it.")
  }
  if (ALLOWED.has(word)) return { kind: 'query' }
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
