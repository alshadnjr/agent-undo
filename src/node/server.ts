import { randomBytes, timingSafeEqual } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { UndoError } from '../core/types.ts'
import type { AgentUndo } from '../core/undo.ts'
import { mcpServer } from './mcp.ts'

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
}

export interface ServerOptions {
  undo: AgentUndo
  /** The built console page. */
  assets: string
  version: string
  port?: number
  /** How long a tool call waits for a decision, in milliseconds. */
  patience?: number
}

export interface Running {
  /** The address of the console, with the key that lets a person in. */
  url: string
  /** The address that agents connect to. */
  mcp: string
  close(): Promise<void>
}

/**
 * Serves the console for people and the tools for agents, on this computer only.
 * Deciding needs a key that is printed in the terminal and never given to agents.
 */
export async function serve({ undo, assets, version, port = 4280, patience }: ServerOptions): Promise<Running> {
  const key = randomBytes(24).toString('base64url')
  const streams = new Set<ServerResponse>()
  let cookie = ''
  let hosts = new Set<string>()

  const server = createServer((request, response) => {
    handle(request, response).catch((error) => {
      if (error instanceof UndoError) return json(response, 409, { problem: error.problem })
      console.error(error)
      if (!response.headersSent)
        json(response, 500, {
          problem: { code: 'failed', message: 'Something went wrong. The terminal has the details.' },
        })
      else response.end()
    })
  })

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    response.setHeader('X-Content-Type-Options', 'nosniff')
    response.setHeader('Referrer-Policy', 'no-referrer')
    // Checking the host stops other websites from reaching this server through a DNS trick.
    if (!hosts.has(request.headers.host ?? '')) return void response.writeHead(421).end('Unknown host')
    const { origin } = request.headers
    if (origin && !hosts.has(origin.replace(/^http:\/\//, ''))) return void response.writeHead(403).end('Wrong origin')

    const url = new URL(request.url ?? '/', 'http://localhost')
    if (url.pathname === '/mcp') return agent(request, response)
    if (url.pathname.startsWith('/api/')) {
      if (!allowed(request))
        return json(response, 401, { problem: { code: 'failed', message: 'Open the link from the terminal again.' } })
      return api(request, response, url.pathname)
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') return void response.writeHead(405).end()
    if (url.searchParams.has('key')) {
      if (equal(url.searchParams.get('key')!, key)) {
        response.setHeader('Set-Cookie', `${cookie}=${key}; HttpOnly; SameSite=Strict; Path=/`)
      }
      // Drops the key from the address bar and the browser history.
      return void response.writeHead(303, { Location: '/' }).end()
    }
    return page(url.pathname, response)
  }

  async function agent(request: IncomingMessage, response: ServerResponse): Promise<void> {
    // Nothing is kept between calls, so agents can reconnect whenever they like.
    if (request.method !== 'POST') return void response.writeHead(405, { Allow: 'POST' }).end()
    const mcp = mcpServer(undo, version, patience)
    const transport = new StreamableHTTPServerTransport({})
    response.on('close', () => {
      void transport.close()
      void mcp.close()
    })
    await mcp.connect(transport as Parameters<typeof mcp.connect>[0])
    await transport.handleRequest(request, response)
  }

  async function api(request: IncomingMessage, response: ServerResponse, pathname: string): Promise<void> {
    if (request.method === 'GET' && pathname === '/api/events') return events(response)
    const match = /^\/api\/actions\/([\w-]+)\/(approve|block|undo|redo|undo-back-to)$/.exec(pathname)
    if (!match) return json(response, 404, { problem: { code: 'failed', message: 'Not found' } })
    // Browsers can't send this type to another site without asking first.
    if (request.method !== 'POST' || !request.headers['content-type']?.startsWith('application/json')) {
      return void response.writeHead(405).end()
    }
    const [, id, verb] = match as unknown as [string, string, string]
    let body: { note?: unknown }
    try {
      body = JSON.parse((await readBody(request)) || '{}') ?? {}
    } catch {
      return json(response, 400, { problem: { code: 'failed', message: "That isn't valid JSON." } })
    }
    if (verb === 'approve') await undo.approve(id)
    else if (verb === 'block') await undo.block(id, typeof body.note === 'string' ? body.note.slice(0, 500) : undefined)
    else if (verb === 'undo') await undo.undo(id)
    else if (verb === 'redo') await undo.redo(id)
    else await undo.undoBackTo(id)
    json(response, 200, {})
  }

  function events(response: ServerResponse): void {
    response.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
    })
    const send = (name: string, data: unknown) => response.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`)
    send('start', { actions: undo.list(), handles: undo.handles, untracked: undo.untracked, mcp: address('/mcp') })
    const stop = undo.onChange((action) => send('action', action))
    const beat = setInterval(() => response.write(': still here\n\n'), 20_000)
    streams.add(response)
    response.on('close', () => {
      stop()
      clearInterval(beat)
      streams.delete(response)
    })
  }

  async function page(pathname: string, response: ServerResponse): Promise<void> {
    const file = path.join(assets, pathname === '/' ? 'index.html' : path.normalize(pathname))
    if (!file.startsWith(path.resolve(assets) + path.sep)) return void response.writeHead(404).end('Not found')
    try {
      const content = await readFile(file)
      response.writeHead(200, {
        'Content-Type': TYPES[path.extname(file)] ?? 'application/octet-stream',
        'Cache-Control': pathname.startsWith('/assets/') ? 'max-age=31536000, immutable' : 'no-cache',
        'Content-Security-Policy':
          "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      })
      response.end(content)
    } catch {
      response.writeHead(404).end('Not found')
    }
  }

  const allowed = (request: IncomingMessage) => {
    const found = request.headers.cookie?.split('; ').find((part) => part.startsWith(`${cookie}=`))
    return found !== undefined && equal(found.slice(cookie.length + 1), key)
  }
  const address = (pathname: string) => `http://127.0.0.1:${(server.address() as AddressInfo).port}${pathname}`

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', resolve)
  })
  const { port: actual } = server.address() as AddressInfo
  hosts = new Set([`127.0.0.1:${actual}`, `localhost:${actual}`])
  // Cookies ignore the port, so two copies need different names.
  cookie = `agent_undo_${actual}`

  return {
    url: address(`/?key=${key}`),
    mcp: address('/mcp'),
    close: () =>
      new Promise((resolve) => {
        for (const stream of streams) stream.end()
        server.close(() => resolve())
        server.closeAllConnections()
      }),
  }
}

function equal(a: string, b: string): boolean {
  const [left, right] = [Buffer.from(a), Buffer.from(b)]
  return left.length === right.length && timingSafeEqual(left, right)
}

async function readBody(request: IncomingMessage): Promise<string> {
  let body = ''
  for await (const chunk of request) {
    body += chunk
    if (body.length > 10_000) throw new UndoError('failed', 'That is too long.')
  }
  return body
}

function json(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
  response.end(JSON.stringify(value))
}
