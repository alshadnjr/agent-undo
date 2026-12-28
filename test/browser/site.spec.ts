import AxeBuilder from '@axe-core/playwright'
import type { Page } from '@playwright/test'
import { expect, test } from '@playwright/test'

const problems: string[] = []
test.beforeEach(async ({ page }) => {
  problems.length = 0
  page.on('pageerror', (error) => problems.push(String(error)))
  page.on('console', (message) => {
    if (message.type() === 'error') problems.push(message.text())
  })
  page.on('response', (response) => {
    if (response.status() >= 400) problems.push(`${response.status()} ${response.url()}`)
  })
})
test.afterEach(() => expect(problems).toEqual([]))

const open = async (page: Page) => {
  await page.goto('/')
  // Either the 3D table or the still picture that stands in for it.
  await expect(page.locator('canvas.yes, .still')).toHaveCount(1)
}
/** Waits until the page has stopped scrolling. */
const still = (page: Page) =>
  page.waitForFunction(async () => {
    const before = scrollY
    // Frames, not time: a busy test machine can go a while without drawing one.
    for (let i = 0; i < 20; i++) await new Promise(requestAnimationFrame)
    return scrollY === before
  })
/** Scrolls to a place in the story, from 0 to 1. */
const storyAt = (page: Page, part: number) =>
  page.evaluate((p) => {
    const story = document.querySelector<HTMLElement>('.story')!
    const top = story.getBoundingClientRect().top + scrollY
    scrollTo({ top: top + (story.offsetHeight - innerHeight) * p, behavior: 'instant' })
  }, part)
const tally = (page: Page) =>
  page.evaluate(() =>
    [...document.querySelectorAll('.wheel > span')]
      .map((wheel) =>
        Math.round(Number(/translateY\((-?[\d.]+)%/.exec((wheel as HTMLElement).style.transform)?.[1]) / -10),
      )
      .join(''),
  )

test('the agent can be let loose and undone, with the button or a push', async ({ page }) => {
  await open(page)
  const title = page.locator('h1')
  await expect(title).toContainText('An undo button for AI agents')
  await page.getByRole('button', { name: 'Let the agent loose' }).click()
  await expect(title).toHaveClass(/down/)
  await page.getByRole('button', { name: 'Undo', exact: true }).click()
  await expect(title).not.toHaveClass(/down/)

  // Pushes every part of the picture until a domino gives way.
  if (await page.locator('canvas.yes').count()) {
    const { width, height } = page.viewportSize()!
    await expect(async () => {
      for (let x = 0.1; x < 0.95; x += 0.06) {
        await page.mouse.click(width * x, height * 0.72)
        if (await page.getByRole('button', { name: 'Undo', exact: true }).count()) return
      }
      throw new Error('no domino was hit')
    }).toPass({ timeout: 40_000 })
    await page.getByRole('button', { name: 'Undo', exact: true }).click()
  }
})

test('scrolling tells the story, and scrolling back undoes it', async ({ page }) => {
  await open(page)
  const now = page.locator('.steps .now')
  const steps: [number, string, string][] = [
    [0.1, 'The agent asks', '156'],
    [0.42, 'You see what would go', '156'],
    [0.7, 'You decide', '50'],
    [0.96, 'You take it back', '156'],
  ]
  for (const [part, name, count] of [...steps, ...steps.toReversed()]) {
    await storyAt(page, part)
    await expect(now).toContainText(name)
    await expect.poll(() => tally(page)).toBe(count)
  }
})

test('the playground runs the real engine through all four mistakes', async ({ page }) => {
  test.slow()
  await open(page)
  await page.getByRole('button', { name: 'Start the agent' }).click()
  const approve = page.getByRole('button', { name: 'Approve', exact: true })
  const effect = page.locator('.effect')

  // Postgres has to start first, and a busy test machine is also drawing the 3D by processor.
  await expect(effect).toHaveText('Deletes 41 in customers and 65 in orders', { timeout: 60_000 })
  await page.getByRole('button', { name: 'Show 33 more' }).click()
  await expect(page.getByRole('region', { name: 'Changes in customers' }).locator('tbody tr')).toHaveCount(41)
  await approve.click()

  await expect(effect).toHaveText('Changes 6 in products')
  await page.getByLabel('A note for the agent').fill('That is 90% off')
  await page.getByRole('button', { name: 'Block', exact: true }).click()

  await expect(effect).toHaveText('Edits 1 file')
  await expect(page.locator('.diff .new')).toContainText('"free_over": 25,')
  await approve.click()

  await expect(effect).toHaveText('Drops backups, with 12 rows in it')
  await approve.click()
  await expect(page.getByRole('heading', { name: 'This happened' })).toBeVisible()
  await page.getByRole('button', { name: 'Undo', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'This was undone' })).toBeVisible()
  await page.getByRole('button', { name: 'Do it again' }).click()
  await expect(page.getByRole('heading', { name: 'This happened' })).toBeVisible()

  await page.getByRole('button', { name: 'Waiting 0' }).click()
  await expect(page.getByText('None yet.')).toBeVisible()
  await page.getByRole('button', { name: 'Undone 0' }).click()
  await page.getByRole('button', { name: 'Approved 3' }).click()
  await expect(page.locator('.entry')).toHaveCount(3)
  await page.getByRole('button', { name: 'All 4' }).click()

  await page.locator('.entry', { hasText: 'UPDATE products' }).click()
  await expect(page.getByText('You said: That is 90% off')).toBeVisible()
  await page.locator('.entry', { hasText: 'DELETE FROM customers' }).click()
  await page.getByRole('button', { name: 'Undo this and the 2 changes after it' }).click()
  await expect(page.locator('.entry .undone')).toHaveCount(3)

  await page.getByRole('button', { name: 'Start again with a fresh shop' }).click()
  await expect(effect).toHaveText('Deletes 41 in customers and 65 in orders')
})

test('every link in the menu leads somewhere', async ({ page, isMobile }) => {
  await open(page)
  const menu = page.getByRole('button', { name: 'Menu' })
  for (const [name, id] of [
    ['Install', 'install'],
    ['Try it', 'try'],
    ['How it works', 'how'],
    ['Limits', 'limits'],
  ] as const) {
    if (isMobile) await menu.click()
    await page.getByRole('link', { name, exact: true }).click()
    await expect
      .poll(() => page.evaluate((i) => Math.abs(document.getElementById(i)!.getBoundingClientRect().top), id))
      .toBeLessThan(8)
    await still(page)
    // Scrolling back up a little brings the menu back.
    await expect(async () => {
      if (isMobile) await page.evaluate(() => scrollBy(0, -100))
      else await page.mouse.wheel(0, -100)
      await expect(page.locator('.nav')).not.toHaveClass(/away/, { timeout: 500 })
    }).toPass()
  }
  if (isMobile) {
    await page.evaluate(() => scrollTo({ top: 0, behavior: 'instant' }))
    await menu.click()
    await page.keyboard.press('Escape')
    await expect(page.locator('.sheet')).toHaveCount(0)
    await expect(menu).toBeFocused()
  }
  for (const link of await page.locator('a[href^="https:"]').all()) {
    expect(await link.getAttribute('href')).toMatch(
      /^https:\/\/(github\.com\/alshadnjr\/agent-undo|alshadh-portfolio\.vercel\.app)$/,
    )
  }
})

test('a shared link opens at its section, and a link holds its aim while the page changes', async ({ page }) => {
  const off = (id: string) =>
    page.evaluate((i) => Math.abs(document.getElementById(i)!.getBoundingClientRect().top), id)
  for (const id of ['how', 'try', 'limits', 'install']) {
    await page.goto('about:blank')
    await page.goto(`/#${id}`)
    await expect(page.locator('canvas.yes, .still')).toHaveCount(1)
    await expect.poll(() => off(id), id).toBeLessThan(2)
  }
  await page.evaluate(() => scrollTo({ top: 0, behavior: 'instant' }))
  await page.evaluate(() => {
    document.querySelector<HTMLElement>('a[href="#limits"]')!.click()
    setTimeout(() => {
      const extra = document.createElement('div')
      extra.style.height = '400px'
      document.getElementById('try')!.append(extra)
    }, 250)
  })
  await expect.poll(() => off('limits')).toBeLessThan(2)
  await page.waitForTimeout(500)
  expect(await off('limits')).toBeLessThan(2)
})

test('a key press stops the trip to a section', async ({ page }) => {
  await open(page)
  // In the page itself, so that a slow test machine can't miss the moment. The trip follows the
  // clock, so one long frame can still carry it all the way. Then there was nothing to stop: go again.
  const pressed = await page.evaluate(async () => {
    const end = document.getElementById('install')!.offsetTop
    for (let i = 0; i < 10; i++) {
      scrollTo({ top: 0, behavior: 'instant' })
      while (scrollY > 0) await new Promise(requestAnimationFrame)
      document.querySelector<HTMLElement>('a[href="#install"]')!.click()
      while (scrollY < 50) await new Promise(requestAnimationFrame)
      const at = scrollY
      dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift' }))
      if (at < end - 2) return at
    }
    throw new Error('the trip was always over before the key press')
  })
  await still(page)
  expect(Math.abs((await page.evaluate(() => scrollY)) - pressed)).toBeLessThan(2)
  await page.evaluate(() => scrollTo({ top: 0, behavior: 'instant' }))
  await page.waitForTimeout(800)
  expect(await page.evaluate(() => scrollY)).toBe(0)
})

test('the setup boxes switch and copy', async ({ page, browserName, context }) => {
  if (browserName === 'chromium') await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  await open(page)
  const panel = page.getByRole('tabpanel')
  await expect(panel).toContainText('claude mcp add')
  await page.getByRole('tab', { name: 'Cursor' }).click()
  await expect(panel).toContainText('mcpServers')
  await page.keyboard.press('ArrowRight')
  await expect(page.getByRole('tab', { name: 'Another agent' })).toBeFocused()
  await expect(panel).toContainText('http://127.0.0.1:4280/mcp')
  const copies = page.getByRole('button', { name: /^Copy / })
  await expect(copies).toHaveCount(3)
  if (browserName !== 'chromium') return
  for (const [i, text] of [
    [0, 'demo'],
    [1, 'start --database'],
    [2, '/mcp'],
  ] as const) {
    await copies.nth(i).click()
    await expect(copies.nth(i)).toHaveText('Copied')
    expect(await page.evaluate(() => navigator.clipboard.readText())).toContain(text)
  }
})

test('nothing spills over the side, at any width', async ({ page }) => {
  await open(page)
  for (const width of [320, 390, 600, 768, 1024, 1440, 1920]) {
    await page.setViewportSize({ width, height: 800 })
    for (const part of [0, 0.25, 0.5, 0.75, 1]) {
      await page.evaluate(
        (p) => scrollTo({ top: document.documentElement.scrollHeight * p, behavior: 'instant' }),
        part,
      )
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth - innerWidth),
        `${width}px`,
      ).toBeLessThanOrEqual(0)
    }
  }
})

test('the words fit, and do not collide with the picture, on short and small screens', async ({ page }) => {
  await open(page)
  for (const [width, height] of [
    [320, 568],
    [375, 667],
    [430, 932],
    [820, 1180],
    [1024, 640],
    [1280, 720],
    [1920, 1080],
  ] as const) {
    await page.setViewportSize({ width, height })
    await page.evaluate(() => scrollTo({ top: 0, behavior: 'instant' }))
    const buttons = (await page.locator('.buttons').boundingBox())!
    expect(buttons.y + buttons.height, `${width}x${height}`).toBeLessThan(height * 0.68)
    for (const part of [0.1, 0.42, 0.7, 0.96]) {
      await storyAt(page, part)
      const step = (await page.locator('.steps .now').boundingBox())!
      expect(step.y, `${width}x${height}`).toBeGreaterThan(0)
      expect(step.y + step.height, `${width}x${height}`).toBeLessThan(height - 40)
    }
  }
})

test('has no accessibility faults', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await open(page)
  const check = async (where: string) => {
    const { violations } = await new AxeBuilder({ page }).exclude('.steps li:not(.now)').analyze()
    expect(violations.map((v) => `${where}: ${v.id} ${v.nodes[0]?.html}`)).toEqual([])
  }
  await check('top')
  await storyAt(page, 0.7)
  await expect(page.locator('.steps .now')).toContainText('You decide')
  await page.waitForTimeout(500)
  await check('story')
  await page.getByRole('button', { name: 'Start the agent' }).click()
  await expect(page.locator('.effect')).toBeVisible()
  await page.waitForTimeout(500)
  await check('playground')
})

test('works with reduced motion', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await open(page)
  await page.getByRole('button', { name: 'Let the agent loose' }).click()
  await page.getByRole('button', { name: 'Undo', exact: true }).click()
  await storyAt(page, 0.7)
  await expect.poll(() => tally(page)).toBe('50')
  await expect(page.locator('.check').first()).toHaveCSS('transform', 'none')
})

test('works without 3D', async ({ page }) => {
  await page.addInitScript(() => {
    HTMLCanvasElement.prototype.getContext = () => null
  })
  await page.goto('/')
  await expect(page.locator('.still')).toBeVisible()
  await page.getByRole('button', { name: 'Let the agent loose' }).click()
  await page.getByRole('button', { name: 'Undo', exact: true }).click()
  await storyAt(page, 0.7)
  await expect.poll(() => tally(page)).toBe('50')
  // Three.js reports the missing context itself.
  expect(problems.splice(0).filter((problem) => !/WebGL/.test(problem))).toEqual([])
})
