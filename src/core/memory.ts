import type { Disk, StoredFile } from './files.ts'
import { UndoError } from './types.ts'
import type { Saved, Store } from './undo.ts'

/** Keeps the history in memory. For the browser and for tests. */
export function memoryStore(): Store {
  const actions = new Map<string, Saved>()
  const blobs = new Map<string, Uint8Array>()
  return {
    load: async () => structuredClone([...actions.values()]),
    save: async (saved) => void actions.set(saved.action.id, structuredClone(saved)),
    forget: async (ids) => {
      for (const id of ids) actions.delete(id)
    },
    put: async (hash, bytes) => void blobs.set(hash, bytes),
    get: async (hash) => blobs.get(hash),
  }
}

/** A folder in memory. For the browser and for tests. */
export function memoryDisk(start: Record<string, string> = {}): Disk {
  const files = new Map<string, StoredFile>(
    Object.entries(start).map(([path, text]) => [path, { bytes: new TextEncoder().encode(text) }]),
  )
  return {
    resolve: async (path) => {
      const parts: string[] = []
      for (const part of path.split('/')) {
        if (part === '' || part === '.') continue
        if (part === '..' && !parts.pop()) throw new UndoError('failed', `${path} is outside the folder.`)
        if (part !== '..') parts.push(part)
      }
      return parts.join('/') || '.'
    },
    read: async (path) => files.get(path),
    write: async (path, file) => void files.set(path, file),
    remove: async (path) => void files.delete(path),
    nearest: async () => '.', // Folders only exist while they hold a file here.
    list: async (path) =>
      [...files.keys()].filter((name) => path === '.' || name === path || name.startsWith(`${path}/`)).sort(),
  }
}
