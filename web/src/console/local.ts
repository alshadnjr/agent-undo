import { PGlite } from '@electric-sql/pglite'
import { playAgent, shop, shopFiles } from '../../../src/core/demo.ts'
import { memoryDisk, memoryStore } from '../../../src/core/memory.ts'
import { pglite } from '../../../src/core/pglite.ts'
import { UndoError } from '../../../src/core/types.ts'
import { AgentUndo } from '../../../src/core/undo.ts'
import type { Client, Snapshot } from './client.ts'
import { withAction } from './client.ts'

/** Runs the real engine on a real Postgres, both inside this tab. */
export async function localClient(pause: number): Promise<Client> {
  const database = await PGlite.create()
  await database.exec(shop())
  const undo = await AgentUndo.open({ database: pglite(database), disk: memoryDisk(shopFiles), store: memoryStore() })
  let snapshot: Snapshot = { actions: [], handles: undo.handles, untracked: undo.untracked, connected: true }
  const listeners = new Set<(snapshot: Snapshot) => void>()
  undo.onChange((action) => {
    snapshot = { ...snapshot, actions: withAction(snapshot.actions, structuredClone(action)) }
    for (const listener of listeners) listener(snapshot)
  })
  void playAgent(undo, pause)

  return {
    subscribe(listener) {
      listeners.add(listener)
      listener(snapshot)
      return () => listeners.delete(listener)
    },
    async decide(id, verb, note) {
      try {
        if (verb === 'approve') await undo.approve(id)
        else if (verb === 'block') await undo.block(id, note)
        else if (verb === 'undo') await undo.undo(id)
        else if (verb === 'redo') await undo.redo(id)
        else await undo.undoBackTo(id)
        return undefined
      } catch (error) {
        return error instanceof UndoError ? error.problem : { code: 'failed', message: String(error) }
      }
    },
  }
}
