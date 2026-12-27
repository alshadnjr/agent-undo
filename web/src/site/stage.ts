import type { Layout } from '../world/layouts.ts'
import { arrow, table, word } from '../world/layouts.ts'
import type { Look, Shot, World } from '../world/World.ts'
import recorded from './recorded.json'

const LOOK: Look = { tile: '#fff6e6', marked: '#0f2038', pip: '#0f2038', shadow: '#06122a' }
const rows = { customers: recorded.customers.map(Boolean), orders: recorded.orders.map(Boolean) }
const doomed = [...rows.customers, ...rows.orders].flatMap((gone, i) => (gone ? [i] : []))
export const TOTAL = recorded.customers.length + recorded.orders.length
export const LOST = { customers: rows.customers.filter(Boolean).length, orders: rows.orders.filter(Boolean).length }

const HERO = 0
const STORY = 1
const END = 2
const UNDO_SPEED = 1.5

const clamp = (value: number) => Math.min(1, Math.max(0, value))
/** 0 before `from`, 1 after `to`, and a straight line in between. */
export const ramp = (value: number, from: number, to: number) => clamp((value - from) / (to - from))

/** The scroll positions where each step of the story begins. */
export const STEPS = [0, 0.2, 0.46, 0.73]

interface Parts {
  canvas: HTMLCanvasElement
  /** The red that spreads over the table when rows are lost. */
  spill: HTMLElement
  hero: HTMLElement
  story: HTMLElement
  end: HTMLElement
}

export interface StageEvents {
  onStep(step: number): void
  onStanding(count: number): void
  onFallen(fallen: boolean): void
}

/** Turns scrolling, pushing and undoing into what the dominoes do. */
export class Stage {
  readonly #parts: Parts
  readonly #events: StageEvents
  readonly #still: boolean
  #world?: World
  #shots: Shot[] = []
  /** Which way time runs in the hero and at the end. */
  readonly #direction = [-1, 0, -1]
  /** Where the red starts from, in pixels, for the hero, the story and the end. */
  readonly #origin: [number, number][] = [
    [0, 0],
    [0, 0],
    [0, 0],
  ]
  #tops = { story: 0, storyEnd: 1, end: 0, height: 1 }
  #tall = false
  #step = -1
  #standing = -1
  #spill = ''
  #red = 0
  /** On a tall screen the closing scene scrolls away with the text, instead of behind it. */
  #lift = 0
  #gone = false

  constructor(parts: Parts, events: StageEvents, still: boolean) {
    this.#parts = parts
    this.#events = events
    this.#still = still
    this.measure()
  }

  /** Loads the 3D part. The page works without it. */
  async load(): Promise<boolean> {
    try {
      const { World } = await import('../world/World.ts')
      if (this.#gone) return false
      const world = new World(this.#parts.canvas, this.#shots, LOOK)
      world.setShots(this.#shots, doomed)
      // Everything starts knocked over, and the page undoes that first.
      if (!this.#still) for (const shot of [HERO, END]) world.clocks[shot] = world.duration(shot)
      this.#world = world
      this.measure()
      return true
    } catch {
      return false
    }
  }

  measure(): void {
    const { story, end, canvas } = this.#parts
    const height = canvas.clientHeight
    const width = canvas.clientWidth
    const top = (element: HTMLElement) => element.getBoundingClientRect().top + scrollY
    this.#tops = {
      story: top(story),
      storyEnd: top(story) + story.offsetHeight - innerHeight,
      end: top(end),
      height: innerHeight,
    }
    this.#tall = height > width
    this.#shots = this.#makeShots(height)
    this.#world?.setShots(this.#shots, doomed)
    this.#world?.resize(width, height)
  }

  #makeShots(height: number): Shot[] {
    // The word fills whatever the opening text leaves free. Offsets ignore scroll effects.
    const copy = this.#parts.hero.firstElementChild as HTMLElement
    const free = Math.min(0.68, (copy.offsetTop + copy.offsetHeight) / height + 0.025)
    const tall = this.#tall
    const layouts: Layout[] = [word(tall), table(rows, tall), arrow()]
    const views: Omit<Shot, 'layout'>[] = tall
      ? [
          { round: -10, up: 56, region: [0.07, free, 0.93, 0.965] },
          { round: 20, up: 50, region: [0.06, 0.12, 0.94, 0.55] },
          { round: 0, up: 58, region: [0.2, 0.1, 0.8, 0.36] },
        ]
      : [
          { round: -14, up: 48, region: [0.05, free, 0.95, 0.95] },
          { round: 24, up: 42, region: [0.42, 0.14, 0.97, 0.9] },
          { round: 0, up: 56, region: [0.6, 0.2, 0.96, 0.84] },
        ]
    return views.map((view, i) => ({ ...view, layout: layouts[i]! }))
  }

  /** Lets the agent loose from a point on the screen, or from the first domino. */
  push(x?: number, y?: number): boolean {
    const shot = this.#current()
    if (shot === STORY || this.#direction[shot] === 1) return false
    const world = this.#world
    if (!world) {
      this.#direction[shot] = 1
      this.#events.onFallen(true)
      return true
    }
    if (world.clocks[shot]! > 0.6) return false
    let index: number | undefined = 0
    if (x !== undefined && y !== undefined) index = world.pick(shot, x, y + this.#lift)
    if (index === undefined) return false
    this.#shots[shot]!.layout = [word(this.#tall), table(rows, this.#tall), arrow()][shot]!
    if (x !== undefined) world.pushFrom(shot, index)
    world.clocks[shot] = 0
    this.#origin[shot] = world.locate(shot, index)
    this.#direction[shot] = 1
    if (shot === HERO) this.#events.onFallen(true)
    return true
  }

  undo(): void {
    this.#direction[HERO] = -1
    this.#events.onFallen(false)
  }

  /** In the closing scene, a push undoes itself. */
  point(x: number, y: number): boolean {
    const shot = this.#current()
    if (!this.#world || shot === STORY) return false
    this.#world.point(x, y + this.#lift)
    return this.#direction[shot] !== 1 && this.#world.pick(shot, x, y + this.#lift) !== undefined
  }

  unpoint(): void {
    this.#world?.unpoint()
  }

  #current(): number {
    const { story, end, height } = this.#tops
    return scrollY > end - height * 0.6 ? END : scrollY > story - height * 0.5 ? STORY : HERO
  }

  tick(delta: number): void {
    const { story, storyEnd, end, height } = this.#tops
    const y = scrollY
    const progress = ramp(y, story, storyEnd)
    const step = STEPS.findLastIndex((from) => progress >= from)
    if (step !== this.#step) {
      this.#step = step
      this.#events.onStep(step)
    }

    const world = this.#world
    const layout = this.#shots[STORY]!.layout
    const fall = ramp(progress, 0.48, 0.68) - ramp(progress, 0.76, 0.93)
    const clock = fall * layout.duration
    const standing = layout.places.reduce((sum, place) => sum + Number(place.delay >= clock || clock === 0), 0)
    if (standing !== this.#standing) {
      this.#standing = standing
      this.#events.onStanding(standing)
    }

    const atEnd = y > storyEnd + height * 1.2
    const visible = !(y > storyEnd + height * 1.45 && y < end - height)
    this.#parts.canvas.style.visibility = visible ? '' : 'hidden'
    const lift = this.#tall && atEnd ? Math.min(height, Math.max(0, y - end)) : 0
    if (lift !== this.#lift) this.#parts.canvas.style.transform = lift ? `translateY(${-lift}px)` : ''
    this.#lift = lift

    if (world) {
      world.view = atEnd ? END : this.#still ? Number(y > story * 0.6) : ramp(y, height * 0.12, story)
      world.marking = ramp(progress, 0.22, 0.36) - ramp(progress, 0.93, 0.98)
      world.clocks[STORY] = clock
      for (const shot of [HERO, END]) {
        const seen = shot === HERO ? y < height : y > end - height * 0.5
        const longest = world.duration(shot)
        if (this.#still) world.clocks[shot] = this.#direction[shot] === 1 ? longest : 0
        else if (seen) {
          const speed = this.#direction[shot] === 1 ? 1 : -UNDO_SPEED
          world.clocks[shot] = Math.min(longest, Math.max(0, world.clocks[shot]! + delta * speed))
        }
        if (shot === END && this.#direction[END] === 1 && world.clocks[END]! >= longest) this.#direction[END] = -1
      }
      // Leaving the hero always tidies up behind you.
      if (y > height * 0.7 && this.#direction[HERO] === 1) this.undo()
      if (visible) world.render(delta)
    }
    this.#flood(delta, fall, progress > 0 && !atEnd)
  }

  /** Spreads or drains the red. A circle that only changes size is cheap to draw. */
  #flood(delta: number, fall: number, inStory: boolean): void {
    const shot = this.#current()
    const loose = shot !== STORY && this.#direction[shot] === 1
    if (inStory || shot === STORY) this.#red = fall
    else if (this.#still) this.#red = Number(loose)
    else {
      const world = this.#world
      const pace = world ? world.duration(shot) : 1.5
      this.#red = clamp(this.#red + (delta / pace) * (loose ? 1.15 : -UNDO_SPEED * 1.25))
    }
    const { canvas, spill } = this.#parts
    if (shot === STORY && this.#world && this.#red > 0 && this.#origin[STORY]![0] === 0) {
      this.#origin[STORY] = this.#world.locate(STORY, doomed[0]!)
    }
    const [x, y] = this.#origin[shot]!
    const reach = Math.hypot(Math.max(x, canvas.clientWidth - x), Math.max(y, canvas.clientHeight - y) + this.#lift)
    const next = `translate(${x}px, ${y - this.#lift}px) scale(${((this.#red * reach) / 50).toFixed(4)})`
    if (next !== this.#spill) spill.style.transform = this.#spill = next
  }

  dispose(): void {
    this.#gone = true
    this.#world?.dispose()
  }
}
