import type Lenis from 'lenis'

/**
 * Makes links to a section land exactly on it, also when the page is opened at one,
 * and when something above it changes height on the way there.
 */
export function sectionLinks(lenis: Lenis | undefined): { moved(): void; stop(): void } {
  let aim: HTMLElement | undefined
  let opening = false
  /** How far down the page the target was when the trip began. */
  let goal = 0
  const place = () => (aim ? aim.getBoundingClientRect().top + scrollY : 0)
  const find = (hash: string) => document.getElementById(decodeURIComponent(hash.slice(1))) ?? undefined
  const go = (smooth: boolean) => {
    if (!aim) return
    if (!lenis || !smooth) return aim.scrollIntoView({ behavior: 'instant' })
    goal = place()
    lenis.resize()
    // A set length, because easing towards a target never quite ends and would fight the next scroll.
    lenis.scrollTo(aim, { duration: 1.1, easing: (t) => 1 - (1 - t) ** 4, onComplete: land })
  }
  const land = () => {
    // Usually there already. This settles the last pixels.
    go(false)
    letGo()
  }
  const letGo = () => {
    aim = undefined
    opening = false
  }

  const onClick = (event: MouseEvent) => {
    const link = (event.target as Element).closest?.<HTMLAnchorElement>('a[href^="#"]')
    const section = link && find(link.hash)
    if (!section || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return
    event.preventDefault()
    if (location.hash !== link.hash) history.pushState(null, '', link.hash)
    // Tab carries on from here, as it would after an ordinary link.
    section.tabIndex = -1
    section.focus({ preventScroll: true })
    aim = section
    go(true)
  }
  document.addEventListener('click', onClick)
  // The person comes first: a touch, a key or a scroll of their own ends the trip.
  const takeOver = (event: Event) => {
    if (!aim) return
    letGo()
    // The smooth scrolling handles the wheel itself.
    if (event.type !== 'wheel') lenis?.scrollTo(scrollY, { immediate: true, force: true })
  }
  const takeovers = ['wheel', 'touchstart', 'keydown', 'pointerdown'] as const
  for (const name of takeovers) addEventListener(name, takeOver, { passive: true })

  const [entry] = performance.getEntriesByType('navigation') as PerformanceNavigationTiming[]
  if (location.hash && entry?.type !== 'back_forward') {
    // The page is drawn after the browser looks for the section, so take it there now,
    // and keep it there until the fonts have settled.
    aim = find(location.hash)
    opening = true
    go(false)
    void document.fonts.ready.then(land)
  }

  return {
    moved() {
      if (opening) go(false)
      // A trip that was cut short must not start again later.
      else if (lenis?.isScrolling !== 'smooth') letGo()
      else if (Math.abs(place() - goal) > 1) go(true)
    },
    stop() {
      document.removeEventListener('click', onClick)
      for (const name of takeovers) removeEventListener(name, takeOver)
    },
  }
}
