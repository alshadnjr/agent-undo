import { randomUUID } from 'node:crypto'
import { mkdir, open, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { Saved, Store } from '../core/undo.ts'

/**
 * Keeps the history in a folder: one JSON file per action, and old versions of files
 * by the hash of their content.
 */
export async function folderStore(directory: string): Promise<Store> {
  const actions = path.join(directory, 'actions')
  const blobs = path.join(directory, 'files')
  await mkdir(actions, { recursive: true, mode: 0o700 })
  await mkdir(blobs, { recursive: true, mode: 0o700 })
  // The history can hold customer data, so keep it out of version control.
  await writeFile(path.join(directory, '.gitignore'), '*\n')

  const load = async () => {
    const names = (await readdir(actions)).filter((name) => name.endsWith('.json'))
    return Promise.all(names.map(async (name) => JSON.parse(await readFile(path.join(actions, name), 'utf8')) as Saved))
  }

  return {
    load,
    save: (saved) => replace(path.join(actions, `${saved.action.id}.json`), JSON.stringify(saved)),
    async forget(ids) {
      for (const id of ids) await rm(path.join(actions, `${id}.json`), { force: true })
      const steps = (await load()).flatMap((saved) => saved.steps ?? [])
      const needed = new Set(steps.flatMap((step) => [step.before?.hash, step.after?.hash]))
      for (const name of await readdir(blobs)) {
        if (!needed.has(name)) await rm(path.join(blobs, name), { force: true })
      }
    },
    put: (hash, bytes) => replace(path.join(blobs, hash), bytes),
    async get(hash) {
      try {
        return await readFile(path.join(blobs, hash))
      } catch {
        return undefined
      }
    },
  }
}

/** Writes a file so that a crash leaves either the old version or the new one. */
async function replace(file: string, data: string | Uint8Array): Promise<void> {
  const temporary = `${file}.${randomUUID().slice(0, 8)}.tmp`
  const handle = await open(temporary, 'w', 0o600)
  try {
    await handle.writeFile(data)
    await handle.sync()
  } finally {
    await handle.close()
  }
  await rename(temporary, file)
}
