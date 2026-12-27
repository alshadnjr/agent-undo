import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { PGlite } from '@electric-sql/pglite'
import { script, shop, shopFiles } from '../core/demo.ts'
import { memoryStore } from '../core/memory.ts'
import { pglite } from '../core/pglite.ts'
import { AgentUndo } from '../core/undo.ts'
import { folder } from './disk.ts'

/** A made-up shop with a real Postgres inside this process, and a folder that is deleted afterwards. */
export async function openDemo(): Promise<{ undo: AgentUndo; close: () => Promise<void> }> {
  const root = await mkdtemp(path.join(tmpdir(), 'agent-undo-demo-'))
  for (const [name, text] of Object.entries(shopFiles)) {
    await mkdir(path.dirname(path.join(root, name)), { recursive: true })
    await writeFile(path.join(root, name), text)
  }
  const database = await PGlite.create()
  await database.exec(shop())
  const undo = await AgentUndo.open({ database: pglite(database), disk: await folder(root), store: memoryStore() })
  return {
    undo,
    async close() {
      await undo.close()
      await rm(root, { recursive: true, force: true })
    },
  }
}

/** A pretend agent. It makes one mistake after another, and waits for each decision. */
export async function playAgent(undo: AgentUndo, pause = 1200): Promise<void> {
  for (const { request, reason } of script) {
    await sleep(pause)
    const outcome = await undo.propose(request, reason)
    if (outcome.status !== 'pending' || !('action' in outcome)) continue
    while ((await undo.waitForDecision(outcome.action.id, 60_000)).status === 'pending');
  }
}
