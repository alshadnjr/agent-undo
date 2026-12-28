import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { request as rawRequest } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, before, describe, test } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { playAgent } from '../src/core/demo.ts'
import type { Action, AgentUndo } from '../src/core/index.ts'
import { openDemo } from '../src/node/demo.ts'
import type { Running } from '../src/node/server.ts'
import { serve } from '../src/node/server.ts'

let assets: string
let undo: AgentUndo
let closeDemo: () => Promise<void>
let running: Running
let agent: Client
let key: string
let base: string

before(async () => {
  assets = await mkdtemp(path.join(tmpdir(), 'agent-undo-assets-'))
  await mkdir(path.join(assets, 'assets'))
  await writeFile(path.join(assets, 'index.html'), '<title>console</title>')
  await writeFile(path.join(assets, 'assets/a.js'), '1')
  ;({ undo, close: closeDemo } = await openDemo())
  running = await serve({ undo, assets, version: '0.0.0', port: 0, patience: 300 })
  base = new URL(running.url).origin
  key = new URL(running.url).hash.replace('#key=', '')
  agent = new Client({ name: 'test', version: '1' })
  await agent.connect(new StreamableHTTPClientTransport(new URL(running.mcp)) as Parameters<Client['connect']>[0])
})
after(async () => {
  await agent.close()
  await running.close()
  await closeDemo()
  await rm(assets, { recursive: true })
})

async function call(name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
  const result = await agent.callTool({ name, arguments: args })
  const [first] = result.content as { text: string }[]
  return { text: first!.text, isError: Boolean(result.isError) }
}
const decide = (id: string, verb: string, body: unknown = {}, headers: Record<string, string> = {}) =>
  fetch(`${base}/api/actions/${id}/${verb}`, {
    method: 'POST',
    headers: { 'x-agent-undo-key': key, 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })
const newest = () => undo.list()[0] as Action
const pending = async () => {
  while (newest()?.status !== 'pending') await new Promise((resolve) => setTimeout(resolve, 5))
  return newest()
}

describe('the tools an agent gets', () => {
  test('never include a way to approve or undo', async () => {
    const { tools } = await agent.listTools()
    assert.deepEqual(tools.map((tool) => tool.name).sort(), [
      'check_change',
      'delete_file',
      'list_files',
      'move_file',
      'read_file',
      'run_sql',
      'write_file',
    ])
  })

  test('read at once', async () => {
    assert.equal((await call('run_sql', { sql: 'select count(*) from customers' })).text, '["count"]\n["60"]')
    assert.match((await call('list_files', {})).text, /config\/shipping.json/)
    assert.match((await call('read_file', { path: 'emails/welcome.txt' })).text, /Your desk is waiting/)
  })

  test('report mistakes as errors', async () => {
    assert.deepEqual(await call('run_sql', { sql: 'selec 1' }), {
      text: '"SELEC" is not an SQL command.',
      isError: true,
    })
    const missing = await call('run_sql', { sql: 'select * from nope' })
    assert.deepEqual([missing.isError, /does not exist/.test(missing.text)], [true, true])
    assert.equal((await call('read_file', { path: '../../etc/passwd' })).isError, true)
  })

  test('wait for a person, and hear the answer', async () => {
    const asking = call('run_sql', { sql: "delete from customers where plan = 'free' returning id", reason: 'Tidying' })
    const action = await pending()
    assert.equal(action.reason, 'Tidying')
    assert.equal((await decide(action.id, 'approve')).status, 200)
    assert.match((await asking).text, /^Done\. customers: \d+ deleted\. orders: \d+ deleted\.$/)
    assert.equal((await decide(action.id, 'undo')).status, 200)
    assert.match((await call('check_change', { id: action.id })).text, /has undone it/)
    assert.equal((await call('run_sql', { sql: 'select count(*) from customers' })).text, '["count"]\n["60"]')
  })

  test('hear why they were blocked', async () => {
    const asking = call('delete_file', { path: 'emails' })
    await decide((await pending()).id, 'block', { note: 'We still send these' })
    assert.match((await asking).text, /blocked.*We still send these/)
  })

  test('can give up waiting and ask again later', async () => {
    const waiting = await call('run_sql', { sql: 'delete from orders' })
    assert.match(waiting.text, /has not happened/)
    const { id } = newest()
    assert.ok(waiting.text.includes(id))
    const again = call('check_change', { id })
    await decide(id, 'block')
    assert.match((await again).text, /blocked/)
  })
})

describe('the console', () => {
  test('sends the history, then each change as it happens', async () => {
    const response = await fetch(`${base}/api/events?key=${key}`)
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader()
    const first = (await reader.read()).value!
    assert.match(first, /^event: start\ndata: \{"actions":\[/)
    const asking = call('move_file', { from: 'emails', to: 'mail' })
    let seen = ''
    while (!seen.includes('"kind":"move"')) seen += (await reader.read()).value
    await decide(newest().id, 'block')
    await asking
    await reader.cancel()
  })

  test('explains a conflict', async () => {
    const response = await decide(newest().id, 'approve')
    assert.equal(response.status, 409)
    assert.match(
      ((await response.json()) as { problem: { message: string } }).problem.message,
      /is blocked, not pending/,
    )
    assert.equal((await decide('nope', 'undo')).status, 409)
    const broken = {
      method: 'POST',
      headers: { 'x-agent-undo-key': key, 'content-type': 'application/json' },
      body: '{',
    }
    assert.equal((await fetch(`${base}/api/actions/x/block`, broken)).status, 400)
    assert.equal((await decide(newest().id, 'explode')).status, 404)
  })

  test('serves its own files and nothing else', async () => {
    assert.match(await (await fetch(base)).text(), /console/)
    assert.equal((await fetch(`${base}/assets/a.js`)).status, 200)
    for (const bad of ['/..%2f..%2fetc%2fpasswd', '/assets', '/nope', '/%2e%2e/x']) {
      assert.equal((await fetch(base + bad)).status, 404, bad)
    }
  })
})

describe('keeping others out', () => {
  test('needs the key to see or decide anything', async () => {
    const { id } = newest()
    for (const wrong of ['', key.slice(1), `${key}x`]) {
      assert.equal((await decide(id, 'approve', {}, { 'x-agent-undo-key': wrong })).status, 401)
      assert.equal((await fetch(`${base}/api/events?key=${wrong}`)).status, 401)
    }
    // Links end up in logs and histories, so a key in one must not be enough to decide.
    const inLink = await fetch(`${base}/api/actions/${id}/approve?key=${key}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
    })
    assert.equal(inLink.status, 401)
  })

  test('never hands the key to the browser as a cookie, which other local servers would receive', async () => {
    const response = await fetch(running.url)
    assert.equal(response.headers.get('set-cookie'), null)
    assert.ok(!(await response.text()).includes(key))
  })

  test('turns away other websites', async () => {
    assert.equal((await decide(newest().id, 'approve', {}, { origin: 'http://evil.example' })).status, 403)
    assert.equal((await decide(newest().id, 'approve', {}, { 'content-type': 'text/plain' })).status, 405)
    const status = await new Promise((resolve) => {
      const { port } = new URL(base)
      rawRequest({ port, host: '127.0.0.1', path: '/mcp', method: 'POST', headers: { host: 'evil.example' } }, (r) =>
        resolve(r.statusCode),
      ).end()
    })
    assert.equal(status, 421)
  })
})

test('the demo plays from start to end', async () => {
  const demo = await openDemo()
  const playing = playAgent(demo.undo, 0)
  const stop = demo.undo.onChange((action) => {
    if (action.status === 'pending' && !action.running) void demo.undo.approve(action.id)
  })
  await playing
  stop()
  const actions = demo.undo.list()
  assert.deepEqual(
    actions.map((action) => action.status),
    ['applied', 'applied', 'applied', 'applied'],
  )
  await demo.undo.undoBackTo(actions.at(-1)!.id)
  assert.ok(demo.undo.list().every((action) => action.status === 'undone'))
  await demo.close()
})
