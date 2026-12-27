import type Lenis from 'lenis'

/**
 * Makes links to a section land exactly on it, also when the page is opened at one,
 * and when something above it changes height on the way there.
 */
export function sectionLinks(lenis: Lenis | undefined): { moved(): void; stop(): void } {
  let aim: HTMLElement | undefined
  const find = (hash: string) => document.getElementById(decodeURIComponent(hash.slice(1))) ?? undefined
  const go = (smooth: boolean) => {
    if (!aim) return
    if (!lenis || !smooth) return aim.scrollIntoView({ behavior: 'instant' })
    lenis.resize()
    lenis.scrollTo(aim, { onComplete: land })
  }
  const land = () => {
    // Usually there already. This settles the last pixels.
    go(false)
    letGo()
  }
  const letGo = () => {
    aim = undefined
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
  // The person comes first: any scrolling of their own ends the trip.
  const takeovers = ['wheel', 'touchstart', 'keydown', 'pointerdown'] as const
  for (const name of takeovers) addEventListener(name, letGo, { passive: true })

  const [entry] = performance.getEntriesByType('navigation') as PerformanceNavigationTiming[]
  if (location.hash && entry?.type !== 'back_forward') {
    // The page is drawn after the browser looks for the section, so take it there now,
    // and keep it there until the fonts have settled.
    aim = find(location.hash)
    go(false)
    void document.fonts.ready.then(land)
  }

  return {
    moved: () => go(Boolean(lenis?.isScrolling)),
    stop() {
      document.removeEventListener('click', onClick)
      for (const name of takeovers) removeEventListener(name, letGo)
    },
  }
}
