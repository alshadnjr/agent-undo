import type { Action, Problem } from '../../../src/core/types.ts'

export interface Snapshot {
  /** Newest first. */
  actions: Action[]
  handles: { database: boolean; files: boolean }
  untracked: string[]
  /** The address for agents. The website has none. */
  mcp?: string
  connected: boolean
}

export type Verb = 'approve' | 'block' | 'undo' | 'redo' | 'undo-back-to'

export interface Client {
  subscribe(listener: (snapshot: Snapshot) => void): () => void
  /** Resolves with a problem if it did not go through. */
  decide(id: string, verb: Verb, note?: string): Promise<Problem | undefined>
}

export function withAction(actions: Action[], action: Action): Action[] {
  const at = actions.findIndex((other) => other.id === action.id)
  return at < 0 ? [action, ...actions] : actions.with(at, action)
}

const OFFLINE: Problem = {
  code: 'failed',
  message: "Can't reach Agent Undo. Check that it is still running in the terminal.",
}

/** Talks to the server that this page came from. */
export function serverClient(): Client {
  return {
    subscribe(listener) {
      let snapshot: Snapshot = {
        actions: [],
        handles: { database: false, files: false },
        untracked: [],
        connected: false,
      }
      const update = (next: Partial<Snapshot>) => {
        snapshot = { ...snapshot, ...next }
        listener(snapshot)
      }
      const events = new EventSource('/api/events')
      events.addEventListener('start', (event) => update({ ...JSON.parse(event.data), connected: true }))
      events.addEventListener('action', (event) =>
        update({ actions: withAction(snapshot.actions, JSON.parse(event.data)) }),
      )
      events.addEventListener('error', () => update({ connected: false }))
      return () => events.close()
    },
    async decide(id, verb, note) {
      try {
        const response = await fetch(`/api/actions/${id}/${verb}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ note }),
        })
        if (response.ok) return undefined
        return ((await response.json()) as { problem: Problem }).problem
      } catch {
        return OFFLINE
      }
    },
  }
}
