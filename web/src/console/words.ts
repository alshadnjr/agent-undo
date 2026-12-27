import type { Action, Request } from '../../../src/core/types.ts'

export const count = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en')} ${n === 1 ? one : many}`

/** A short name for a request, for the list. */
export function title(request: Request): string {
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
    return `${did ? 'Dropped' : 'Drops'} ${preview.tables.map((t) => t.table).join(', ')}, with ${count(rows, 'row')} in it`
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
    return `${verb} ${found.map((t) => `${t[op].toLocaleString('en')} in ${t.table}`).join(' and ')}`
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
