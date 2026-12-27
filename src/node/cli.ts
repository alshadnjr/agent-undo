#!/usr/bin/env node
import { readFileSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { playAgent } from '../core/demo.ts'
import { UndoError } from '../core/types.ts'
import { AgentUndo } from '../core/undo.ts'
import { openDemo } from './demo.ts'
import { folder } from './disk.ts'
import { lock } from './lock.ts'
import { postgres } from './pg.ts'
import type { Running } from './server.ts'
import { serve } from './server.ts'
import { folderStore } from './store.ts'

const HELP = `
  Agent Undo: an undo button for AI agents

  agent-undo demo      Try it with a made-up shop. Nothing of yours is touched.
  agent-undo start     Look after a database, a folder, or both.
  agent-undo clean     Permanently delete old history.

  Options for start
    --database <url>       A Postgres address. DATABASE_URL works too.
    --folder <path>        The folder an agent may change files in.
    --auto-approve <n>     Don't ask about changes to this many rows or files, or fewer.
    --max-rows <n>         Refuse changes to more rows than this. (default: 10000)

  Options for clean
    --older-than <days>    Delete finished changes older than this.

  Options for all
    --port <n>             Where the console listens. (default: 4280)
    --history <path>       Where the history is kept. (default: .agent-undo)
    --help, --version
`

const here = path.dirname(fileURLToPath(import.meta.url))
const { version } = JSON.parse(readFileSync(path.join(here, '../../package.json'), 'utf8')) as { version: string }
const assets = path.resolve(here, '../console')

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      database: { type: 'string' },
      folder: { type: 'string' },
      port: { type: 'string' },
      history: { type: 'string', default: '.agent-undo' },
      'auto-approve': { type: 'string' },
      'max-rows': { type: 'string' },
      'older-than': { type: 'string' },
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'v' },
    },
  })
  if (values.version) return console.log(version)
  const [command, ...rest] = positionals
  if (values.help || !command) return console.log(HELP)
  if (rest.length) throw new UndoError('failed', `Unexpected "${rest[0]}". Try agent-undo --help.`)
  const port = whole('port', values.port) ?? 4280

  if (command === 'demo') {
    const { undo, close } = await openDemo()
    const running = await listen(undo, port)
    console.log(
      `\n  A pretend agent is about to make some mistakes in a made-up shop.\n\n  Watch it here:  ${running.url}\n\n  Press Ctrl+C to stop.\n`,
    )
    stopWith(running, close)
    await playAgent(undo)
    return
  }

  const url = values.database ?? process.env.DATABASE_URL
  const history = path.resolve(values.history)
  if (command === 'start') {
    if (!url && !values.folder) {
      throw new UndoError(
        'failed',
        'Tell it what to look after, with --database, --folder, or both. To try it first, run agent-undo demo.',
      )
    }
    const { undo, close } = await open(history, url, values.folder, {
      autoApprove: whole('auto-approve', values['auto-approve']),
      maxRows: whole('max-rows', values['max-rows']),
    })
    const running = await listen(undo, port).catch(async (error) => {
      await close()
      throw error
    })
    console.log(`
  Agent Undo is running.

  For you:         ${running.url}
  For your agent:  ${running.mcp}

  Claude Code:     claude mcp add --transport http agent-undo ${running.mcp}
`)
    if (undo.untracked.length) {
      console.log(
        `  Changes to these tables will be refused, because they have no primary key\n  or belong to another user: ${undo.untracked.join(', ')}\n`,
      )
    }
    stopWith(running, close)
    return
  }

  if (command === 'clean') {
    const days = whole('older-than', values['older-than'])
    if (days === undefined)
      throw new UndoError('failed', 'Say how much to keep, for example: agent-undo clean --older-than 30')
    const { undo, close } = await open(history, url, values.folder ?? '.')
    try {
      const old = undo.list().some((action) => action.request.kind === 'sql')
      if (old && !url)
        throw new UndoError(
          'failed',
          'This history includes database changes. Add --database so they can be deleted there too.',
        )
      const count = await undo.forgetBefore(new Date(Date.now() - days * 86_400_000))
      console.log(`Deleted ${count} ${count === 1 ? 'change' : 'changes'} from the history.`)
    } finally {
      await close()
    }
    return
  }
  throw new UndoError('failed', `There is no command "${command}". Try agent-undo --help.`)
}

async function open(
  history: string,
  url: string | undefined,
  root: string | undefined,
  options: { autoApprove?: number | undefined; maxRows?: number | undefined } = {},
) {
  await mkdir(history, { recursive: true, mode: 0o700 })
  const release = await lock(history)
  const database = url ? postgres(url) : undefined
  try {
    const undo = await AgentUndo.open({
      ...(database && { database }),
      ...(root && { disk: await folder(root, history) }),
      store: await folderStore(history),
      ...(options.autoApprove !== undefined && { autoApprove: options.autoApprove }),
      ...(options.maxRows !== undefined && { maxRows: options.maxRows }),
    })
    return {
      undo,
      async close() {
        await undo.close()
        await release()
      },
    }
  } catch (error) {
    await database?.close()
    await release()
    throw error
  }
}

async function listen(undo: AgentUndo, port: number): Promise<Running> {
  try {
    return await serve({ undo, assets, version, port })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error
    throw new UndoError('failed', `Port ${port} is taken. Pick another with --port.`)
  }
}

function stopWith(running: Running, close: () => Promise<void>): void {
  const stop = async () => {
    await running.close()
    await close()
    process.exit(0)
  }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
}

function whole(name: string, value: string | undefined): number | undefined {
  if (value === undefined) return undefined
  if (!/^\d+$/.test(value)) throw new UndoError('failed', `--${name} needs a whole number, not "${value}".`)
  return Number(value)
}

main().catch((error: NodeJS.ErrnoException) => {
  const usage = error.code?.startsWith('ERR_PARSE_ARGS')
  const refused = error.code === 'ECONNREFUSED' || error.code === 'ENOTFOUND'
  if (refused) console.error("Can't reach the database. Check the address and that Postgres is running.")
  else if (error instanceof UndoError || usage || error.code) console.error(error.message)
  else console.error(error)
  process.exit(1)
})
