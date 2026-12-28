import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, test } from 'node:test'
import type { Action, Request } from '../src/core/index.ts'
import { AgentUndo } from '../src/core/index.ts'
import { folder } from '../src/node/disk.ts'
import { folderStore } from '../src/node/store.ts'

let root: string
let undo: AgentUndo
const at = (...parts: string[]) => path.join(root, ...parts)
const open = async () => AgentUndo.open({ disk: await folder(root), store: await folderStore(at('.agent-undo')) })

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'agent-undo-'))
  await mkdir(at('docs/deep'), { recursive: true })
  await writeFile(at('readme.md'), 'hello\n')
  await writeFile(at('docs/a.txt'), 'a')
  await writeFile(at('docs/deep/b.bin'), new Uint8Array([0, 255, 1]))
  undo = await open()
})
afterEach(() => rm(root, { recursive: true, force: true }))

async function snapshot(directory = root): Promise<Record<string, string>> {
  const found: Record<string, string> = {}
  for (const entry of await readdir(directory, { withFileTypes: true, recursive: true })) {
    const full = path.join(entry.parentPath, entry.name)
    if (full.includes('.agent-undo')) continue
    found[path.relative(root, full)] = entry.isFile() ? (await readFile(full)).toString('hex') : 'folder'
  }
  return found
}
async function propose(request: Request): Promise<Action> {
  const outcome = await undo.propose(request)
  assert.ok('action' in outcome)
  return outcome.action
}
async function roundTrip(request: Request): Promise<Action> {
  const start = await snapshot()
  const action = await propose(request)
  assert.deepEqual(await snapshot(), start, 'a preview must not touch the files')
  await undo.approve(action.id)
  assert.equal(action.status, 'applied', action.problem?.message)
  const changed = await snapshot()
  assert.notDeepEqual(changed, start)
  await undo.undo(action.id)
  assert.deepEqual(await snapshot(), start)
  await undo.redo(action.id)
  assert.deepEqual(await snapshot(), changed)
  await undo.undo(action.id)
  assert.deepEqual(await snapshot(), start)
  return action
}

describe('changing files', () => {
  test('edits a file', async () => {
    const action = await roundTrip({ kind: 'write', path: 'readme.md', content: 'bye\n' })
    assert.deepEqual(action.preview, {
      kind: 'files',
      files: [{ path: 'readme.md', op: 'edit', before: 'hello\n', after: 'bye\n', bytesBefore: 6, bytesAfter: 4 }],
    })
  })
  test('creates a file in a new folder, and removes both on undo', async () => {
    await roundTrip({ kind: 'write', path: 'new/folder/c.txt', content: '' })
  })
  test('leaves a folder that was empty before in place', async () => {
    await mkdir(at('uploads/today'), { recursive: true })
    await roundTrip({ kind: 'write', path: 'uploads/today/c.txt', content: 'c' })
    await roundTrip({ kind: 'write', path: 'uploads/today/new/d.txt', content: 'd' })
    await roundTrip({ kind: 'move', from: 'docs', to: 'uploads/today/docs' })
  })
  test('deletes a folder with a binary file in it', async () => {
    const action = await roundTrip({ kind: 'delete', path: 'docs' })
    assert.equal(action.size, 2)
    const files = action.preview?.kind === 'files' ? action.preview.files : []
    assert.equal(files[1]?.before, undefined)
    assert.equal(files[1]?.bytesBefore, 3)
  })
  test('moves a file and a folder', async () => {
    await roundTrip({ kind: 'move', from: 'readme.md', to: 'docs/readme.md' })
    await roundTrip({ kind: 'move', from: 'docs', to: 'pages' })
  })
  test('keeps the permissions', { skip: process.platform === 'win32' }, async () => {
    await chmod(at('readme.md'), 0o750)
    const action = await propose({ kind: 'write', path: 'readme.md', content: 'x' })
    await undo.approve(action.id)
    assert.equal((await stat(at('readme.md'))).mode & 0o777, 0o750)
    await undo.undo(action.id)
    assert.equal((await stat(at('readme.md'))).mode & 0o777, 0o750)
  })
  test('blocks a change, and passes the note on', async () => {
    const action = await propose({ kind: 'delete', path: 'readme.md' })
    await undo.block(action.id, 'Keep the readme')
    assert.deepEqual([action.status, action.note], ['blocked', 'Keep the readme'])
    assert.equal(await undo.readFile('readme.md'), 'hello\n')
  })
})

describe('when a file has moved on', () => {
  test('approving stops and shows a new preview', async () => {
    const action = await propose({ kind: 'write', path: 'readme.md', content: 'bye\n' })
    await writeFile(at('readme.md'), 'newer\n')
    await undo.approve(action.id)
    assert.equal(action.status, 'pending')
    assert.equal(action.problem?.code, 'changed-since-preview')
    assert.equal(action.preview?.kind === 'files' && action.preview.files[0]?.before, 'newer\n')
    assert.equal(await undo.readFile('readme.md'), 'newer\n')
  })
  test('undoing refuses to overwrite it, and touches nothing else', async () => {
    const action = await propose({ kind: 'move', from: 'docs', to: 'pages' })
    await undo.approve(action.id)
    await writeFile(at('pages/a.txt'), 'edited')
    const now = await snapshot()
    await assert.rejects(undo.undo(action.id), /1 file has changed since/)
    assert.deepEqual(await snapshot(), now)
    assert.deepEqual(action.problem?.items, ['pages/a.txt'])
  })
})

describe('staying inside the folder', () => {
  const rejects = (request: Request, pattern: RegExp) => assert.rejects(undo.propose(request), pattern)
  test('refuses paths that lead out of it', async () => {
    for (const bad of ['../x', '/etc/passwd', 'docs/../../x', 'a\0b']) {
      await rejects({ kind: 'write', path: bad, content: 'x' }, /outside the folder/)
      await assert.rejects(undo.readFile(bad), /outside the folder/)
    }
    await rejects({ kind: 'move', from: 'readme.md', to: '../x' }, /outside the folder/)
  })
  test('refuses links', { skip: process.platform === 'win32' }, async () => {
    await symlink(tmpdir(), at('out'))
    await rejects({ kind: 'write', path: 'out/x', content: 'x' }, /goes through a link/)
    await assert.rejects(undo.readFile('out/x'), /goes through a link/)
    assert.ok(!(await undo.listFiles()).some((file) => file.startsWith('out')))
  })
  test('refuses its own history, .git and node_modules', async () => {
    await rejects({ kind: 'delete', path: '.agent-undo' }, /does not touch .agent-undo/)
    await rejects({ kind: 'write', path: '.GIT/config', content: 'x' }, /does not touch .GIT/)
    assert.deepEqual(await undo.listFiles(), ['docs/a.txt', 'docs/deep/b.bin', 'readme.md'])
  })
  test('keeps passwords in .env files away from the agent', async () => {
    await mkdir(at('api'))
    for (const file of ['.env', 'api/.env.local', '.env.example']) await writeFile(at(file), 'SECRET=1')
    for (const file of ['.env', 'api/.env.local', '.ENV']) {
      await assert.rejects(undo.readFile(file), /does not touch .env/i)
      await rejects({ kind: 'move', from: file, to: 'x' }, /does not touch .env/i)
    }
    assert.equal(await undo.readFile('.env.example'), 'SECRET=1')
    assert.ok(!(await undo.listFiles()).some((file) => /\.env(\.local)?$/.test(file)))
  })
  test('knows other spellings of a name on Windows', { skip: process.platform !== 'win32' }, async () => {
    await mkdir(at('.git'))
    await writeFile(at('.git/config'), 'x')
    for (const file of ['.git./config', '.git /config', '.git::$INDEX_ALLOCATION/config', 'readme.md:hidden']) {
      await rejects({ kind: 'write', path: file, content: 'y' }, /not a name/)
    }
    // Some disks give every long name a short one too.
    await assert.rejects(undo.readFile('GIT~1/config'))
    assert.equal(await undo.readFile('README.MD'), 'hello\n')
  })
  test('explains simple mistakes', async () => {
    await rejects({ kind: 'delete', path: 'nope' }, /no file at nope/)
    await rejects({ kind: 'write', path: 'docs', content: 'x' }, /docs is a folder/)
    await rejects({ kind: 'write', path: 'readme.md', content: 'hello\n' }, /already says exactly that/)
    await rejects({ kind: 'move', from: 'readme.md', to: 'docs/a.txt' }, /already a file at docs\/a.txt/)
    await assert.rejects(undo.readFile('docs/deep/b.bin'), /not a text file/)
    await rejects({ kind: 'sql', sql: 'select 1' }, /without a database/)
  })
})

describe('keeping the history on disk', () => {
  test('can undo after a restart', async () => {
    const start = await snapshot()
    const action = await propose({ kind: 'delete', path: 'docs' })
    await undo.approve(action.id)
    undo = await open()
    assert.equal(undo.get(action.id).status, 'applied')
    await undo.undo(action.id)
    assert.deepEqual(await snapshot(), start)
  })
  test('puts everything back if it was cut off halfway', async () => {
    const start = await snapshot()
    const action = await propose({ kind: 'delete', path: 'docs' })
    const file = at('.agent-undo/actions', `${action.id}.json`)
    const saved = JSON.parse(await readFile(file, 'utf8'))
    Object.assign(saved.action, { runs: 1, running: { id: `${action.id}-1`, doing: 'apply' } })
    await writeFile(file, JSON.stringify(saved))
    await rm(at('docs/a.txt'))
    undo = await open()
    assert.deepEqual(await snapshot(), start)
    assert.equal(undo.get(action.id).status, 'pending')
  })
  test('keeps its history out of reach when it has another name', async () => {
    await undo.close()
    const store = await folderStore(at('past'))
    undo = await AgentUndo.open({ disk: await folder(root, at('past')), store })
    assert.ok(!(await undo.listFiles()).some((file) => file.startsWith('past/')))
    for (const path of ['past/.gitignore', 'PAST/x', 'past']) {
      await assert.rejects(undo.propose({ kind: 'write', path, content: '' }), /own history/)
    }
    await undo.propose({ kind: 'write', path: 'pastel.txt', content: 'fine' })
  })
  test('forgets old versions that nothing needs any more', async () => {
    const old = await propose({ kind: 'delete', path: 'docs' })
    await undo.approve(old.id)
    const waiting = await propose({ kind: 'write', path: 'readme.md', content: 'x' })
    assert.equal((await readdir(at('.agent-undo/files'))).length, 4)
    assert.equal(await undo.forgetBefore(new Date(Date.now() + 1000)), 1)
    assert.equal((await readdir(at('.agent-undo/files'))).length, 2)
    assert.equal(undo.get(waiting.id).status, 'pending')
    assert.equal(await readFile(at('.agent-undo/.gitignore'), 'utf8'), '*\n')
  })
})
