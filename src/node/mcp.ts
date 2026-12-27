import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import type { Action, Columns, Outcome, Request } from '../core/types.ts'
import { UndoError } from '../core/types.ts'
import type { AgentUndo } from '../core/undo.ts'

/** Most clients give up on a tool after a minute, so answer before that. */
const PATIENCE = 45_000

const reason = z
  .string()
  .max(500)
  .optional()
  .describe('Why you are making this change, in one short sentence. The person approving it reads this.')

/** The tools an agent gets. None of them can approve anything. */
export function mcpServer(undo: AgentUndo, version: string, patience = PATIENCE): McpServer {
  const server = new McpServer(
    { name: 'agent-undo', version },
    {
      instructions:
        'Use these tools for the database and files they cover, instead of any other way of reaching them. ' +
        'Reads return at once. A person approves each change first, so a change can take a while.',
    },
  )

  const text = (value: string, isError = false) => ({ content: [{ type: 'text' as const, text: value }], isError })
  const attempt = async (work: () => Promise<string>) => {
    try {
      return text(await work())
    } catch (error) {
      if (error instanceof UndoError) return text(error.message, true)
      throw error
    }
  }
  const propose = (request: Request, why?: string) =>
    attempt(async () => {
      const outcome = await undo.propose(request, why)
      if (outcome.status !== 'pending' || !('action' in outcome)) return describe(outcome)
      return describeAction(await undo.waitForDecision(outcome.action.id, patience))
    })

  if (undo.handles.database) {
    server.registerTool(
      'run_sql',
      {
        title: 'Run SQL',
        description:
          'Runs one SQL statement on the Postgres database. Reads return rows at once. INSERT, UPDATE, DELETE, MERGE and DROP TABLE wait for a person to approve them. Other statements are refused, because they could not be undone.',
        inputSchema: { sql: z.string().min(1).max(100_000), reason },
      },
      ({ sql, reason }) => propose({ kind: 'sql', sql }, reason),
    )
  }

  if (undo.handles.files) {
    const path = z.string().min(1).max(1000).describe('A path inside the project folder, such as docs/readme.md')
    server.registerTool(
      'list_files',
      {
        title: 'List files',
        description: 'Lists every file under a folder.',
        inputSchema: { path: path.default('.') },
        annotations: { readOnlyHint: true },
      },
      ({ path }) => attempt(async () => (await undo.listFiles(path)).join('\n') || 'There are no files here.'),
    )
    server.registerTool(
      'read_file',
      {
        title: 'Read a file',
        description: 'Returns the content of a text file.',
        inputSchema: { path },
        annotations: { readOnlyHint: true },
      },
      ({ path }) => attempt(() => undo.readFile(path)),
    )
    server.registerTool(
      'write_file',
      {
        title: 'Write a file',
        description: 'Creates a text file, or replaces everything in it. Waits for a person to approve it.',
        inputSchema: { path, content: z.string().max(5_000_000), reason },
      },
      ({ path, content, reason }) => propose({ kind: 'write', path, content }, reason),
    )
    server.registerTool(
      'delete_file',
      {
        title: 'Delete a file',
        description: 'Deletes a file, or a folder and everything in it. Waits for a person to approve it.',
        inputSchema: { path, reason },
      },
      ({ path, reason }) => propose({ kind: 'delete', path }, reason),
    )
    server.registerTool(
      'move_file',
      {
        title: 'Move a file',
        description: 'Moves or renames a file or a folder. Waits for a person to approve it.',
        inputSchema: { from: path, to: path, reason },
      },
      ({ from, to, reason }) => propose({ kind: 'move', from, to }, reason),
    )
  }

  server.registerTool(
    'check_change',
    {
      title: 'Check a change',
      description: 'Waits for a decision on a change that a person had not decided on yet.',
      inputSchema: { id: z.string() },
      annotations: { readOnlyHint: true },
    },
    ({ id }) => attempt(async () => describeAction(await undo.waitForDecision(id, patience))),
  )

  return server
}

function describe(outcome: Outcome): string {
  if (!('action' in outcome)) return table(outcome.result)
  const rows = outcome.result?.rows.length ? `\n\n${table(outcome.result)}` : ''
  return describeAction(outcome.action) + rows
}

function describeAction(action: Action): string {
  switch (action.status) {
    case 'pending':
      return `${action.problem ? `${action.problem.message} ` : ''}Nobody has decided on this change yet, so it has not happened. Call check_change with id "${action.id}" to keep waiting.`
    case 'applied':
      return `Done. ${summary(action)}`
    case 'blocked':
      return `A person blocked this change, so nothing happened.${action.note ? ` They said: ${action.note}` : ''} Don't try it again another way.`
    case 'refused':
      return action.problem?.message ?? 'This change was refused.'
    case 'undone':
      return 'This change was made, and a person has undone it since.'
  }
}

function summary({ preview, size }: Action): string {
  if (preview?.kind === 'rows') {
    return preview.tables
      .map(({ table, inserted, updated, deleted }) => {
        const parts = [
          inserted && `${inserted} added`,
          updated && `${updated} changed`,
          deleted && `${deleted} deleted`,
        ]
        return `${table}: ${parts.filter(Boolean).join(', ')}.`
      })
      .join(' ')
  }
  if (preview?.kind === 'drop') return `Dropped ${preview.tables.map((t) => t.table).join(', ')}.`
  return `${size} ${size === 1 ? 'file' : 'files'} changed.`
}

function table({ names, rows, more }: Columns): string {
  if (!rows.length) return 'No rows.'
  const lines = [names, ...rows.map((row) => names.map((name) => row[name] ?? null))].map((line) =>
    JSON.stringify(line),
  )
  if (more) lines.push(`Only the first ${rows.length} rows are shown.`)
  return lines.join('\n')
}
