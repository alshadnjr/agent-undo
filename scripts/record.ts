/**
 * Runs the first change of the demo and saves what really happened, for the website.
 * With --check, fails if the saved copy is out of date.
 */
import { readFile, writeFile } from 'node:fs/promises'
import { PGlite } from '@electric-sql/pglite'
import { script, shop } from '../src/core/demo.ts'
import { AgentUndo, memoryStore, pglite } from '../src/core/index.ts'

const file = new URL('../web/src/site/recorded.json', import.meta.url)
const database = await PGlite.create()
await database.exec(shop())
const undo = await AgentUndo.open({ database: pglite(database), store: memoryStore() })

const ids = async (table: string) =>
  (await database.query<{ id: number }>(`select id from ${table} order by id`)).rows.map((row) => row.id)
const start = { customers: await ids('customers'), orders: await ids('orders') }
const outcome = await undo.propose(script[0]!.request, script[0]!.reason)
if (!('action' in outcome)) throw new Error('The demo change should need approval.')
await undo.approve(outcome.action.id)
const left = { customers: new Set(await ids('customers')), orders: new Set(await ids('orders')) }
await undo.undo(outcome.action.id)
const back = { customers: await ids('customers'), orders: await ids('orders') }
if (JSON.stringify(back) !== JSON.stringify(start)) throw new Error('The undo did not bring every row back.')
await undo.close()

const recorded = `${JSON.stringify({
  sql: outcome.action.request.kind === 'sql' && outcome.action.request.sql,
  reason: outcome.action.reason,
  /** For each row in order of id: 1 if the change deleted it. */
  customers: start.customers.map((id) => Number(!left.customers.has(id))),
  orders: start.orders.map((id) => Number(!left.orders.has(id))),
})}\n`

if (process.argv.includes('--check')) {
  if ((await readFile(file, 'utf8').catch(() => '')) !== recorded) {
    console.error('The website shows an old recording. Run: npm run record')
    process.exit(1)
  }
  console.log('The website shows what the engine really does.')
} else {
  await writeFile(file, recorded)
  console.log('Saved.')
}
