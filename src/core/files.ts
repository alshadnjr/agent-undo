import { fingerprint, sha256 } from './hash.ts'
import type { FileChange, Preview, Request } from './types.ts'
import { UndoError } from './types.ts'

/** A folder that the agent may work in. Paths are relative and use forward slashes. */
export interface Disk {
  /** Checks a path and returns it tidied up. Throws if it leads outside the folder. */
  resolve(path: string): Promise<string>
  read(path: string): Promise<StoredFile | undefined>
  /** Replaces the file in one step, and creates folders as needed. */
  write(path: string, file: StoredFile): Promise<void>
  /** Removes the file, and any folders that this leaves empty, up to but not including `keep`. */
  remove(path: string, keep?: string): Promise<void>
  /** The deepest folder on the way to a path that exists already. */
  nearest(path: string): Promise<string>
  /** Every file under a path, or the path itself if it is a file. */
  list(path: string): Promise<string[]>
}

export interface StoredFile {
  bytes: Uint8Array
  /** Unix permissions, where they exist. */
  mode?: number
}

/** Where old versions of files are kept, by the hash of their content. */
export interface Blobs {
  put(hash: string, bytes: Uint8Array): Promise<void>
  get(hash: string): Promise<Uint8Array | undefined>
}

interface Version {
  hash: string
  mode?: number
}
/** One file before and after. A missing side means the file does not exist. */
export interface FileStep {
  path: string
  before?: Version
  after?: Version
  /** For a new file: the folder that was there already, so undoing leaves it in place even if it is empty. */
  folder?: string
}

type FileRequest = Exclude<Request, { kind: 'sql' }>
const LONGEST_SHOWN = 200_000
const MOST_FILES = 500

export class Files {
  readonly #disk: Disk
  readonly #blobs: Blobs

  constructor(disk: Disk, blobs: Blobs) {
    this.#disk = disk
    this.#blobs = blobs
  }

  async read(path: string): Promise<string> {
    const file = await this.#disk.read(await this.#disk.resolve(path))
    if (!file) throw new UndoError('failed', `There is no file at ${path}.`)
    const text = toText(file.bytes)
    if (text === undefined) throw new UndoError('failed', `${path} is not a text file.`)
    return text
  }

  async list(path: string): Promise<string[]> {
    return this.#disk.list(await this.#disk.resolve(path))
  }

  /** Works out what would change. Both versions are stored, but no file is touched. */
  async preview(request: FileRequest): Promise<{ preview: Preview; steps: FileStep[]; fingerprint: string }> {
    const planned = await this.#plan(request)
    if (!planned.length) throw new UndoError('failed', 'The file already says exactly that.')
    const steps: FileStep[] = []
    const files: FileChange[] = []
    for (const { path, before, after } of planned) {
      steps.push({
        path,
        ...(before && { before: await this.#keep(before) }),
        ...(after && { after: await this.#keep(after) }),
        ...(!before && { folder: await this.#disk.nearest(path) }),
      })
      const texts = [before, after].map((file) =>
        file && file.bytes.length <= LONGEST_SHOWN ? toText(file.bytes) : undefined,
      )
      files.push({
        path,
        op: before ? (after ? 'edit' : 'delete') : 'create',
        ...(texts[0] !== undefined && { before: texts[0] }),
        ...(texts[1] !== undefined && { after: texts[1] }),
        bytesBefore: before?.bytes.length ?? 0,
        bytesAfter: after?.bytes.length ?? 0,
      })
    }
    return { preview: { kind: 'files', files }, steps, fingerprint: await fingerprint(steps) }
  }

  /** Goes from `before` to `after`, or the other way round. All of it happens, or none of it. */
  async apply(steps: FileStep[], direction: 'forward' | 'back'): Promise<void> {
    const moves = steps.map(({ path, before, after, folder }) =>
      direction === 'forward' ? { path, folder, from: before, to: after } : { path, folder, from: after, to: before },
    )
    const wrong: string[] = []
    for (const { path, from } of moves) {
      if (!(await this.#is(path, from))) wrong.push(path)
    }
    if (wrong.length) {
      throw new UndoError(
        direction === 'forward' ? 'changed-since-preview' : 'changed-since',
        direction === 'forward'
          ? 'A file changed after the preview, so nothing was run. Here is a new preview to check.'
          : `${wrong.length === 1 ? '1 file has' : `${wrong.length} files have`} changed since, and undoing would overwrite that. Nothing was changed.`,
        wrong,
      )
    }
    const done: typeof moves = []
    try {
      // Write before removing, so that a moved file exists somewhere at every moment.
      for (const move of [...moves].sort((a, b) => Number(!a.to) - Number(!b.to))) {
        done.push(move)
        await this.#put(move.path, move.to, move.folder)
      }
    } catch (error) {
      for (const { path, from, folder } of done.reverse()) await this.#put(path, from, folder)
      throw new UndoError('failed', `Nothing was changed. ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /** After a crash: finishes going back to how things were before the change started. */
  async recover(steps: FileStep[], doing: 'apply' | 'undo'): Promise<void> {
    for (const { path, before, after, folder } of steps) {
      const [start, end] = doing === 'apply' ? [before, after] : [after, before]
      if (await this.#is(path, end)) await this.#put(path, start, folder)
    }
  }

  async #plan(request: FileRequest): Promise<{ path: string; before?: StoredFile; after?: StoredFile }[]> {
    if (request.kind === 'write') {
      const path = await this.#disk.resolve(request.path)
      const before = await this.#disk.read(path)
      if (!before && (await this.#disk.list(path)).length) throw new UndoError('failed', `${path} is a folder.`)
      const bytes = new TextEncoder().encode(request.content)
      if (before && same(before.bytes, bytes)) return []
      return [{ path, ...(before && { before }), after: { ...before, bytes } }]
    }
    const from = await this.#disk.resolve(request.kind === 'move' ? request.from : request.path)
    const paths = await this.#disk.list(from)
    if (!paths.length) throw new UndoError('failed', `There is no file at ${from}.`)
    if (paths.length > MOST_FILES) {
      throw new UndoError(
        'not-undoable',
        `This would touch ${paths.length} files. The limit is ${MOST_FILES} at a time.`,
      )
    }
    const changes: { path: string; before?: StoredFile; after?: StoredFile }[] = []
    for (const path of paths) {
      const file = await this.#disk.read(path)
      if (!file) throw new UndoError('failed', `${path} can't be read.`)
      changes.push({ path, before: file })
      if (request.kind !== 'move') continue
      const to = await this.#disk.resolve(path === from ? request.to : request.to + path.slice(from.length))
      if (await this.#disk.read(to)) throw new UndoError('failed', `There is already a file at ${to}.`)
      changes.push({ path: to, after: file })
    }
    return changes
  }

  async #keep(file: StoredFile): Promise<Version> {
    const hash = await sha256(file.bytes)
    await this.#blobs.put(hash, file.bytes)
    return { hash, ...(file.mode !== undefined && { mode: file.mode }) }
  }

  async #is(path: string, version: Version | undefined): Promise<boolean> {
    const file = await this.#disk.read(await this.#disk.resolve(path))
    if (!file || !version) return !file && !version
    return (await sha256(file.bytes)) === version.hash
  }

  async #put(path: string, version: Version | undefined, folder?: string): Promise<void> {
    if (!version) return this.#disk.remove(path, folder)
    const bytes = await this.#blobs.get(version.hash)
    if (!bytes) throw new Error(`The saved copy of ${path} is missing.`)
    await this.#disk.write(path, { bytes, ...(version.mode !== undefined && { mode: version.mode }) })
  }
}

function toText(bytes: Uint8Array): string | undefined {
  if (bytes.includes(0)) return undefined
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    return undefined
  }
}

const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((byte, i) => byte === b[i])
