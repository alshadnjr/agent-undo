import { randomUUID } from 'node:crypto'
import { chmod, lstat, mkdir, readdir, readFile, realpath, rename, rm, rmdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { Disk } from '../core/files.ts'
import { UndoError } from '../core/types.ts'

/** Folders that are never read, listed or changed. */
const HIDDEN = new Set(['.agent-undo', '.git', 'node_modules'])
/** Files such as .env and .env.local often hold the password that this tool keeps from the agent. */
const isHidden = (name: string) => {
  const lower = name.toLowerCase()
  return HIDDEN.has(lower) || (/^\.env(\.|$)/.test(lower) && !/^\.env\.(example|sample|template)$/.test(lower))
}

/** Works inside one real folder, and refuses to follow links out of it. */
export async function folder(root: string, history?: string): Promise<Disk> {
  const top = await realpath(root).catch(() => {
    throw new UndoError('failed', `There is no folder at ${root}.`)
  })
  // The history may be kept under another name. An agent that could edit it could rewrite the past.
  const kept =
    history &&
    path
      .relative(top, await realpath(history))
      .split(path.sep)
      .join('/')
      .toLowerCase()
  const inside = (relative: string) => `${relative.toLowerCase()}/`.startsWith(`${kept}/`)
  const absolute = (relative: string) => path.join(top, ...relative.split('/'))

  /** Refuses any path that passes through a link, even one that stays inside the folder. */
  async function noLinks(relative: string): Promise<void> {
    let current = top
    for (const part of relative.split('/')) {
      current = path.join(current, part)
      const info = await stat(current)
      if (!info) return
      if (info.isSymbolicLink())
        throw new UndoError('failed', `${relative} goes through a link, which Agent Undo does not follow.`)
    }
  }

  function check(relative: string): void {
    const hidden = relative.split('/').find(isHidden)
    if (hidden) throw new UndoError('failed', `Agent Undo does not touch ${hidden}.`)
    if (kept && inside(relative)) throw new UndoError('failed', 'Agent Undo does not touch its own history.')
  }

  /** The path as the disk spells it. One file can have several names, such as GIT~1 for .git on Windows. */
  async function spelled(relative: string): Promise<string> {
    let rest = ''
    let current = relative
    while (current !== '.' && !(await stat(absolute(current)))) {
      rest = `/${path.posix.basename(current)}${rest}`
      current = path.posix.dirname(current)
    }
    const real = current === '.' ? '' : path.relative(top, await realpath(absolute(current)))
    return `${real.split(path.sep).join('/')}${rest}`.replace(/^\//, '')
  }

  return {
    async resolve(given) {
      const relative = path.relative(top, path.resolve(top, given)).split(path.sep).join('/')
      if (relative === '..' || relative.startsWith('../') || path.isAbsolute(relative) || given.includes('\0')) {
        throw new UndoError('failed', `${given} is outside the folder that Agent Undo looks after.`)
      }
      if (relative === '') return '.'
      // Windows ignores a dot or space at the end of a name, and reads a colon as a hidden part of a file.
      if (process.platform === 'win32' && relative.split('/').some((part) => /[. ]$|:/.test(part))) {
        throw new UndoError('failed', `${given} is not a name that Agent Undo can use on Windows.`)
      }
      check(relative)
      await noLinks(relative)
      check(await spelled(relative))
      return relative
    },

    async read(relative) {
      const file = absolute(relative)
      const info = await stat(file)
      if (!info?.isFile()) return undefined
      return { bytes: await readFile(file), mode: info.mode & 0o777 }
    },

    async write(relative, { bytes, mode }) {
      await noLinks(relative)
      const file = absolute(relative)
      await mkdir(path.dirname(file), { recursive: true })
      const temporary = `${file}.${randomUUID().slice(0, 8)}.tmp`
      try {
        await writeFile(temporary, bytes)
        if (mode !== undefined) await chmod(temporary, mode)
        await rename(temporary, file)
      } catch (error) {
        await rm(temporary, { force: true })
        throw error
      }
    },

    async remove(relative, keep = '.') {
      await noLinks(relative)
      await rm(absolute(relative), { force: true })
      const last = keep === '.' ? top : absolute(keep)
      for (let up = path.dirname(absolute(relative)); up !== last && up.startsWith(top); up = path.dirname(up)) {
        if (up === top) return
        try {
          await rmdir(up)
        } catch {
          return // Not empty.
        }
      }
    },

    async nearest(relative) {
      let folder = path.posix.dirname(relative)
      while (folder !== '.' && !(await stat(absolute(folder)))) folder = path.posix.dirname(folder)
      return folder
    },

    async list(relative) {
      const start = absolute(relative)
      const info = await stat(start)
      if (!info) return []
      if (!info.isDirectory()) return [relative]
      const found: string[] = []
      const walk = async (directory: string, prefix: string) => {
        const entries = await readdir(directory, { withFileTypes: true })
        for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
          if (isHidden(entry.name) || (kept && inside(prefix + entry.name))) continue
          if (entry.isDirectory()) await walk(path.join(directory, entry.name), `${prefix}${entry.name}/`)
          else if (entry.isFile()) found.push(prefix + entry.name)
        }
      }
      await walk(start, relative === '.' ? '' : `${relative}/`)
      return found
    },
  }
}

async function stat(file: string) {
  try {
    return await lstat(file)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined
    throw error
  }
}
