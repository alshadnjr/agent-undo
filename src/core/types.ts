/** A column value as Postgres prints it. Text keeps big numbers exact. */
export type Cell = string | null
export type Row = Record<string, Cell>

export interface RowChange {
  op: 'insert' | 'update' | 'delete'
  before?: Row
  after?: Row
}

export interface TableChange {
  table: string
  key: string[]
  inserted: number
  updated: number
  deleted: number
  /** The first rows only. `more` counts the ones left out. */
  rows: RowChange[]
  more: number
  /** Columns that come out differently on every run, such as `updated_at`. */
  varies: string[]
}

export interface DroppedTable {
  table: string
  rowCount: number
  rows: Row[]
}

export interface FileChange {
  path: string
  op: 'create' | 'edit' | 'delete'
  /** Missing when the file is binary or too long to show. */
  before?: string
  after?: string
  bytesBefore: number
  bytesAfter: number
}

export type Preview =
  | { kind: 'rows'; tables: TableChange[] }
  | { kind: 'drop'; tables: DroppedTable[] }
  | { kind: 'files'; files: FileChange[] }

export type Request =
  | { kind: 'sql'; sql: string }
  | { kind: 'write'; path: string; content: string }
  | { kind: 'delete'; path: string }
  | { kind: 'move'; from: string; to: string }

export type Status = 'pending' | 'applied' | 'undone' | 'blocked' | 'refused'

export interface Action {
  id: string
  /** Counts up from 1, for people to refer to. */
  number: number
  request: Request
  /** What the agent said it was doing, in its own words. */
  reason?: string
  status: Status
  createdAt: string
  decidedAt?: string
  undoneAt?: string
  preview?: Preview
  /** Rows, tables or files touched. */
  size: number
  /** The fingerprint of what was previewed. Applying anything else is an error. */
  fingerprint?: string
  /** What the person told the agent when they blocked it. */
  note?: string
  /** Why it was refused, or why the last attempt did not go through. */
  problem?: Problem
  /** Set while a change is in flight, so that a crash can be sorted out. */
  running?: { id: string; doing: 'apply' | 'undo' }
  /** The committed run that an undo reverses. */
  run?: string
  runs: number
  automatic?: boolean
}

export interface Problem {
  code: 'not-undoable' | 'failed' | 'changed-since-preview' | 'changed-since'
  message: string
  /** Rows or files that stand in the way. */
  items?: string[]
}

export interface Columns {
  names: string[]
  rows: Row[]
  /** True if there were more rows than are handed back. */
  more: boolean
}

/** What an agent gets back. */
export type Outcome =
  /** Nothing would change, so there is nothing to approve. */
  | { status: 'read'; result: Columns }
  | { status: Status; action: Action; result?: Columns }

/** Thrown when a change is turned down for a reason a person or an agent can act on. */
export class UndoError extends Error {
  readonly problem: Problem

  constructor(code: Problem['code'], message: string, items?: string[]) {
    super(message)
    this.name = 'UndoError'
    this.problem = items?.length ? { code, message, items } : { code, message }
  }
}
