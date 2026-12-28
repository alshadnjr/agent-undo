import { fileURLToPath } from 'node:url'
import AxeBuilder from '@axe-core/playwright'
import { expect, test } from '@playwright/test'
import type { AgentUndo } from '../../src/core/index.ts'
import { openDemo } from '../../src/node/demo.ts'
import type { Running } from '../../src/node/server.ts'
import { serve } from '../../src/node/server.ts'

let undo: AgentUndo
let running: Running
let close: () => Promise<void>
const assets = fileURLToPath(new URL('../../dist/console', import.meta.url))

test.beforeEach(async () => {
  ;({ undo, close } = await openDemo())
  running = await serve({ undo, assets, version: '0.0.0', port: 0 })
})
test.afterEach(async () => {
  await running.close()
  await close()
})

test('shows how to connect, then every change as it comes in', async ({ page }) => {
  await page.goto(running.url)
  await expect(page).toHaveURL(`${new URL(running.url).origin}/`)
  await expect(page.getByRole('heading', { name: 'Ready for your agent' })).toBeVisible()
  await expect(page.getByText(running.mcp, { exact: true })).toBeVisible()

  const asked = undo.propose(
    { kind: 'sql', sql: "delete from customers where plan = 'free'" },
    '<img src=x onerror=alert(1)>',
  )
  await expect(page.getByText('<img src=x onerror=alert(1)>')).toBeVisible()
  await expect(page).toHaveTitle('(1) Agent Undo')
  // Text that is still fading in has too little contrast for a moment.
  await expect
    .poll(async () => (await new AxeBuilder({ page }).analyze()).violations.map((violation) => violation.id))
    .toEqual([])
  await asked
  await page.getByRole('button', { name: 'Approve', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'This happened' })).toBeVisible()
  await expect(page).toHaveTitle('Agent Undo')
  await page.reload()
  await page.locator('.entry').click()
  await page.getByRole('button', { name: 'Undo', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'This was undone' })).toBeVisible()
})

test('explains a refusal, a stale preview and a conflict', async ({ page }) => {
  await page.goto(running.url)
  await undo.propose({ kind: 'sql', sql: 'truncate orders' })
  await page.locator('.entry').click()
  await expect(page.getByRole('heading', { name: 'Agent Undo refused this' })).toBeVisible()
  await expect(page.getByRole('alert')).toContainText('Use DELETE without a WHERE instead')

  const change = async (sql: string) => {
    const outcome = await undo.propose({ kind: 'sql', sql })
    if (!('action' in outcome)) throw new Error('expected a change')
    return outcome.action.id
  }
  await change('update products set price = price + 1')
  const other = await change('update products set price = 5 where id = 1')
  await undo.approve(other)
  await page.locator('.entry', { hasText: 'price + 1' }).click()
  await page.getByRole('button', { name: 'Approve', exact: true }).click()
  await expect(page.getByRole('alert')).toContainText('The data changed after the preview')
  await page.getByRole('button', { name: 'Approve', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'This happened' })).toBeVisible()

  await page.locator('.entry', { hasText: 'price = 5' }).click()
  await page.getByRole('button', { name: 'Undo', exact: true }).click()
  await expect(page.getByRole('alert')).toContainText('products 1 was changed')
})

test('shows characters that could disguise a statement', async ({ page }) => {
  await page.goto(running.url)
  await undo.propose(
    { kind: 'sql', sql: 'update products set price = 5 where id = 1 -- \u202etset a si siht' },
    'Safe\u200b',
  )
  await expect(page.locator('.sql')).toContainText('[U+202E]')
  await expect(page.locator('.reason')).toContainText('Safe[U+200B]')
})

test('turns away anyone without the key, and says when the server is gone', async ({ page }) => {
  await page.goto(new URL(running.url).origin)
  await expect(page.getByRole('alert')).toContainText('The connection dropped')
  await page.goto(running.url)
  await expect(page.getByRole('heading', { name: 'Ready for your agent' })).toBeVisible()
  await running.close()
  await expect(page.getByRole('alert')).toContainText('The connection dropped')
})
