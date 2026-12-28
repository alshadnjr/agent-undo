import type { Database } from './database.ts'
import type { Blobs, Disk, FileStep } from './files.ts'
import { Files } from './files.ts'
import type { PostgresOptions } from './postgres.ts'
import { Postgres } from './postgres.ts'
import type { Action, Columns, Outcome, Request } from './types.ts'
import { UndoError } from './types.ts'

/** Where the history is kept. */
export interface Store extends Blobs {
  load(): Promise<Saved[]>
  /** Must be safe against a crash halfway through. */
  save(saved: Saved): Promise<void>
  /** Permanently deletes actions, and any file versions that no other action needs. */
  forget(ids: string[]): Promise<void>
}

export interface Saved {
  action: Action
  steps?: FileStep[]
}

export interface Options extends PostgresOptions {
  database?: Database
  disk?: Disk
  store: Store
  /** Approve changes that touch at most this many rows or files without asking. Dropping a table always asks. */
  autoApprove?: number
}

/**
 * The whole life of a change: an agent proposes it, a person approves or blocks it,
 * and an approved change can be undone later.
 */
export class AgentUndo {
  readonly #postgres?: Postgres
  readonly #files?: Files
  readonly #store: Store
  readonly #autoApprove: number
  readonly #saved = new Map<string, Saved>()
  readonly #listeners = new Set<(action: Action) => void>()
  #queue: Promise<unknown> = Promise.resolve()
  /** Tables that writes will be refused for, because they have no primary key. */
  untracked: string[] = []

  private constructor(options: Options) {
    this.#store = options.store
    this.#autoApprove = options.autoApprove ?? 0
    if (options.database) this.#postgres = new Postgres(options.database, options)
    if (options.disk) this.#files = new Files(options.disk, options.store)
  }

  static async open(options: Options): Promise<AgentUndo> {
    const undo = new AgentUndo(options)
    if (undo.#postgres) undo.untracked = (await undo.#postgres.install()).untracked
    for (const saved of await options.store.load()) undo.#saved.set(saved.action.id, saved)
    await undo.#recover()
    return undo
  }

  get handles(): { database: boolean; files: boolean } {
    return { database: Boolean(this.#postgres), files: Boolean(this.#files) }
  }

  /** Every action, newest first. */
  list(): Action[] {
    return [...this.#saved.values()].map(({ action }) => action).sort((a, b) => b.number - a.number)
  }

  get(id: string): Action {
    return this.#find(id).action
  }

  /** Calls `listener` with every action that is added or changes. Returns a function that stops it. */
  onChange(listener: (action: Action) => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  readFile(path: string): Promise<string> {
    return this.#inTurn(() => this.#needFiles().read(path))
  }

  listFiles(path = '.'): Promise<string[]> {
    return this.#inTurn(() => this.#needFiles().list(path))
  }

  /** Reads go straight through. Changes are previewed, then wait for a person. */
  propose(request: Request, reason?: string): Promise<Outcome> {
    return this.#inTurn(async () => {
      if (request.kind === 'sql') this.#needPostgres()
      else this.#needFiles()
      const action: Action = {
        id: crypto.randomUUID().slice(0, 8),
        number: Math.max(0, ...this.list().map((other) => other.number)) + 1,
        request,
        ...(reason && { reason }),
        status: 'pending',
        createdAt: new Date().toISOString(),
        size: 0,
        runs: 0,
      }
      const saved: Saved = { action }
      try {
        if (request.kind === 'sql') {
          const result = await this.#needPostgres().read(request.sql)
          if (result) return { status: 'read' as const, result }
        }
        const result = await this.#preview(saved)
        if (action.size === 0) return { status: 'read' as const, result: result! }
      } catch (error) {
        const { problem } = asUndoError(error)
        // A typo is between the agent and Postgres. Only a refusal is worth a person's attention.
        if (problem.code === 'failed') throw error
        Object.assign(action, { status: 'refused', problem })
      }
      await this.#save(saved)
      if (action.status === 'pending' && action.preview?.kind !== 'drop' && action.size <= this.#autoApprove) {
        action.automatic = true
        const result = await this.#apply(saved)
        return { status: action.status, action, ...(result && { result }) }
      }
      return { status: action.status, action }
    })
  }

  /** Runs a pending change. If the data has moved on, it stays pending with a new preview. */
  approve(id: string): Promise<Outcome> {
    return this.#inTurn(async () => {
      const saved = this.#find(id, 'pending')
      const result = await this.#apply(saved)
      return { status: saved.action.status, action: saved.action, ...(result && { result }) }
    })
  }

  block(id: string, note?: string): Promise<Action> {
    return this.#inTurn(async () => {
      const saved = this.#find(id, 'pending')
      await this.#settle(saved, 'pending')
      Object.assign(saved.action, { status: 'blocked', decidedAt: new Date().toISOString(), ...(note && { note }) })
      delete saved.action.problem
      await this.#save(saved)
      return saved.action
    })
  }

  undo(id: string): Promise<Action> {
    return this.#inTurn(() => this.#reverse(this.#find(id, 'applied'), 'undone'))
  }

  /** Applies an undone change again, exactly as it was. */
  redo(id: string): Promise<Action> {
    return this.#inTurn(() => this.#reverse(this.#find(id, 'undone'), 'applied'))
  }

  /**
   * Undoes an action and everything applied after it, newest first. Stops at the first
   * one that can't be undone, and leaves the earlier ones alone.
   */
  undoBackTo(id: string): Promise<Action[]> {
    return this.#inTurn(async () => {
      const target = this.#find(id, 'applied').action
      // By when they were applied, which is not always the order they were asked for.
      const later = this.list()
        .filter((action) => action.status === 'applied' && action.decidedAt! >= target.decidedAt!)
        .sort((a, b) => (a.decidedAt! < b.decidedAt! ? 1 : a.decidedAt! > b.decidedAt! ? -1 : b.number - a.number))
      for (const action of later) await this.#reverse(this.#find(action.id), 'undone')
      return later
    })
  }

  /** Waits until a person has decided, or until the time is up. */
  async waitForDecision(id: string, milliseconds: number): Promise<Action> {
    const decided = () => this.get(id).status !== 'pending'
    if (!decided()) {
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer)
          stop()
          resolve()
        }
        const timer = setTimeout(done, milliseconds)
        const stop = this.onChange((action) => {
          if (action.id === id && decided()) done()
        })
      })
    }
    return this.get(id)
  }

  /** Permanently deletes finished actions decided before a date. They can't be undone after this. */
  forgetBefore(date: Date): Promise<number> {
    return this.#inTurn(async () => {
      const old = this.list().filter((a) => a.status !== 'pending' && (a.decidedAt ?? a.createdAt) < date.toISOString())
      if (!old.length) return 0
      const runs = old.flatMap((action) => Array.from({ length: action.runs }, (_, i) => runName(action, i + 1)))
      if (runs.length) await this.#postgres?.forget(runs)
      await this.#store.forget(old.map((action) => action.id))
      for (const { id } of old) this.#saved.delete(id)
      return old.length
    })
  }

  async close(): Promise<void> {
    await this.#queue
    await this.#postgres?.close()
  }

  async #preview(saved: Saved): Promise<Columns | undefined> {
    const { action } = saved
    if (action.request.kind === 'sql') {
      const { result, ...found } = await this.#needPostgres().preview(action.request.sql)
      Object.assign(action, found)
      return result
    }
    const { preview, steps, fingerprint } = await this.#needFiles().preview(action.request)
    saved.steps = steps
    Object.assign(action, { preview, fingerprint, size: steps.length })
    return undefined
  }

  async #apply(saved: Saved): Promise<Columns | undefined> {
    const { action } = saved
    await this.#settle(saved, 'pending')
    const run = await this.#start(saved, 'apply')
    try {
      let result: Columns | undefined
      if (action.request.kind === 'sql') {
        const applied = await this.#needPostgres().apply(action.request.sql, action.fingerprint!, run)
        if (applied.result.names.length) result = applied.result
        if (applied.preview) action.preview = applied.preview
      } else await this.#needFiles().apply(saved.steps!, 'forward')
      Object.assign(action, { status: 'applied', run, decidedAt: new Date().toISOString() })
      await this.#finish(saved)
      return result
    } catch (error) {
      if (await this.#landed(saved, error)) return undefined
      const { problem } = asUndoError(error)
      delete action.automatic
      action.problem = problem
      if (problem.code === 'changed-since-preview') {
        await this.#preview(saved).catch((again) => {
          Object.assign(action, { status: 'refused', problem: asUndoError(again).problem })
        })
      }
      await this.#finish(saved, action.problem)
      return undefined
    }
  }

  async #reverse(saved: Saved, status: 'undone' | 'applied'): Promise<Action> {
    const { action } = saved
    await this.#settle(saved, action.status)
    const run = await this.#start(saved, 'undo')
    try {
      if (action.request.kind === 'sql') await this.#needPostgres().undo(action.run!, run)
      else await this.#needFiles().apply(saved.steps!, status === 'undone' ? 'back' : 'forward')
      Object.assign(action, { status, run })
      if (status === 'undone') action.undoneAt = new Date().toISOString()
      else delete action.undoneAt
      await this.#finish(saved)
      return action
    } catch (error) {
      if (await this.#landed(saved, error)) return action
      await this.#finish(saved, asUndoError(error).problem)
      throw error
    }
  }

  /** Writes down what is about to happen, so that a crash can be sorted out on the next start. */
  async #start(saved: Saved, doing: 'apply' | 'undo'): Promise<string> {
    const { action } = saved
    action.runs++
    action.running = { id: runName(action, action.runs), doing }
    await this.#store.save(saved)
    return action.running.id
  }

  async #finish(saved: Saved, problem?: Action['problem']): Promise<void> {
    delete saved.action.running
    if (problem) saved.action.problem = problem
    else delete saved.action.problem
    await this.#save(saved)
  }

  /** After a crash: works out what became of anything that was still running. */
  async #recover(): Promise<void> {
    for (const saved of this.#saved.values()) {
      const { action } = saved
      if (!action.running) continue
      if (action.request.kind === 'sql') {
        // Started without its database this time. It is settled when the database is back.
        if (!this.#postgres) continue
        await this.#catchUp(saved)
      } else {
        if (!this.#files) continue
        await this.#files.recover(saved.steps!, action.status === 'applied' ? 'undo' : 'apply')
      }
      await this.#finish(saved)
    }
  }

  /** Asks the database whether a run was committed, and brings the action up to date if it was. */
  async #catchUp({ action }: Saved): Promise<boolean> {
    const { id, doing } = action.running!
    if (!(await this.#needPostgres().committed(id))) return false
    const now = new Date().toISOString()
    action.run = id
    if (doing === 'undo' && action.status === 'applied') Object.assign(action, { status: 'undone', undoneAt: now })
    else {
      if (doing === 'apply') action.decidedAt = now
      action.status = 'applied'
      delete action.undoneAt
    }
    return true
  }

  /**
   * An error does not always mean that nothing happened: the connection can break just
   * after Postgres commits. So this checks, rather than let a person approve it twice.
   */
  async #landed(saved: Saved, error: unknown): Promise<boolean> {
    // Agent Undo's own refusals, and errors in files, always leave everything as it was.
    if (saved.action.request.kind !== 'sql' || asUndoError(error).problem.code !== 'failed') return false
    let landed: boolean
    try {
      landed = await this.#catchUp(saved)
    } catch {
      const message = 'The connection to the database was lost, so it is not known yet whether this went through.'
      saved.action.problem = { code: 'failed', message: `${message} Try again to find out. It will not run twice.` }
      await this.#save(saved)
      throw new UndoError('failed', saved.action.problem.message)
    }
    if (landed) await this.#finish(saved)
    return landed
  }

  /** Clears up a lost connection from last time, before anything new is started. */
  async #settle(saved: Saved, expected: Action['status']): Promise<void> {
    if (!saved.action.running) return
    if (saved.action.request.kind === 'sql') await this.#catchUp(saved)
    await this.#finish(saved)
    if (saved.action.status !== expected) {
      throw new UndoError('failed', 'This had already gone through before the connection was lost. Nothing ran twice.')
    }
  }

  async #save(saved: Saved): Promise<void> {
    await this.#store.save(saved)
    this.#saved.set(saved.action.id, saved)
    for (const listener of this.#listeners) listener(saved.action)
  }

  #find(id: string, status?: Action['status']): Saved {
    const saved = this.#saved.get(id)
    if (!saved) throw new UndoError('failed', `There is no action ${id}.`)
    if (status && saved.action.status !== status) {
      throw new UndoError('failed', `Action ${saved.action.number} is ${saved.action.status}, not ${status}.`)
    }
    return saved
  }

  /** One thing at a time, so that two clicks can't race each other. */
  #inTurn<T>(work: () => Promise<T>): Promise<T> {
    const next = this.#queue.then(work)
    this.#queue = next.catch(() => {})
    return next
  }

  #needPostgres(): Postgres {
    if (!this.#postgres) throw new UndoError('failed', 'Agent Undo was started without a database.')
    return this.#postgres
  }

  #needFiles(): Files {
    if (!this.#files) throw new UndoError('failed', 'Agent Undo was started without a folder.')
    return this.#files
  }
}

const runName = (action: Action, count: number) => `${action.id}-${count}`

function asUndoError(error: unknown): UndoError {
  if (error instanceof UndoError) return error
  return new UndoError('failed', error instanceof Error ? error.message : String(error))
}
