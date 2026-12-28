import type { Action, Request } from '../../../src/core/types.ts'

export const count = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en')} ${n === 1 ? one : many}`

/**
 * Characters that show nothing or reverse the text after them. An agent could use them to
 * make a statement look like another one. Joiners stay, because emoji and some languages need them.
 */
const INVISIBLE =
  /[\p{Cc}\u00ad\u061c\u115f\u1160\u17b4\u17b5\u180e\u200b\u200e\u200f\u2028-\u202e\u2060-\u206f\u3164\ufeff\uffa0\u{e0000}-\u{e00ff}]|\u034f|[\u180b-\u180d]|[\u{e0100}-\u{e01ef}]/gu

/** Text that came from an agent or a database, with nothing hidden in it. */
export const plain = (text: string) =>
  text.replace(INVISIBLE, (c) =>
    '\t\n\r'.includes(c) ? c : `[U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}]`,
  )

/** A short name for a request, for the list. */
export const title = (request: Request) => plain(name(request))

function name(request: Request): string {
  if (request.kind === 'write') return `Write ${request.path}`
  if (request.kind === 'delete') return `Delete ${request.path}`
  if (request.kind === 'move') return `Move ${request.from}`
  return request.sql.replace(/\s+/g, ' ').trim()
}

/** What a change does, in one plain sentence. */
export function effect({ preview, status }: Action): string {
  if (!preview) return ''
  const did = status === 'applied' || status === 'undone'
  if (preview.kind === 'drop') {
    const rows = preview.tables.reduce((sum, table) => sum + table.rowCount, 0)
    return `${did ? 'Dropped' : 'Drops'} ${plain(preview.tables.map((t) => t.table).join(', '))}, with ${count(rows, 'row')} in it`
  }
  if (preview.kind === 'files') {
    const ops = {
      create: did ? 'Created' : 'Creates',
      edit: did ? 'Edited' : 'Edits',
      delete: did ? 'Deleted' : 'Deletes',
    }
    const moved = preview.files.some((f) => f.op === 'create') && preview.files.some((f) => f.op === 'delete')
    if (moved) return `${did ? 'Moved' : 'Moves'} ${count(preview.files.length / 2, 'file')}`
    return `${ops[preview.files[0]!.op]} ${count(preview.files.length, 'file')}`
  }
  const parts = (['deleted', 'updated', 'inserted'] as const).flatMap((op) => {
    const found = preview.tables.filter((table) => table[op])
    if (!found.length) return []
    const verb = {
      deleted: did ? 'deleted' : 'deletes',
      updated: did ? 'changed' : 'changes',
      inserted: did ? 'added' : 'adds',
    }[op]
    return `${verb} ${found.map((t) => `${t[op].toLocaleString('en')} in ${plain(t.table)}`).join(' and ')}`
  })
  const text = parts.join(', ')
  return text.charAt(0).toUpperCase() + text.slice(1)
}

export const STATUS: Record<Action['status'], string> = {
  pending: 'Waiting for you',
  applied: 'Approved',
  undone: 'Undone',
  blocked: 'Blocked',
  refused: 'Refused',
}

export function ago(date: string, now = Date.now()): string {
  const seconds = Math.max(0, Math.round((now - Date.parse(date)) / 1000))
  if (seconds < 45) return 'just now'
  if (seconds < 3600) return `${Math.max(1, Math.round(seconds / 60))} min ago`
  if (seconds < 86_400) return `${Math.round(seconds / 3600)} h ago`
  return new Date(date).toLocaleDateString('en', { day: 'numeric', month: 'short' })
}
