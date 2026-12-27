import { readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { UndoError } from '../core/types.ts'

/** Stops two copies from using the same history at once. Returns a function that lets go. */
export async function lock(directory: string): Promise<() => Promise<void>> {
  const file = path.join(directory, 'lock')
  for (;;) {
    try {
      await writeFile(file, String(process.pid), { flag: 'wx' })
      return () => rm(file, { force: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
    const owner = Number(await readFile(file, 'utf8').catch(() => ''))
    if (owner && owner !== process.pid && isRunning(owner)) {
      throw new UndoError('failed', `Agent Undo is already running here (process ${owner}). Stop it first.`)
    }
    // Left behind by a crash.
    await rm(file, { force: true })
  }
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}
