import { AnimatePresence, motion } from 'motion/react'
import { useEffect, useRef, useState } from 'react'
import { GitHub } from './Icons.tsx'
import { REPO } from './links.ts'

const LINKS = [
  { href: '#how', label: 'How it works' },
  { href: '#try', label: 'Try it' },
  { href: '#limits', label: 'Limits' },
  { href: '#install', label: 'Install' },
]

export function Nav() {
  const [open, setOpen] = useState(false)
  const [away, setAway] = useState(false)
  const [tone, setTone] = useState('')
  const button = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    const dark = [...document.querySelectorAll('[data-tone]')]
    let last = scrollY
    const onScroll = () => {
      if (Math.abs(scrollY - last) > 6) {
        setAway(scrollY > last && scrollY > innerHeight * 0.5)
        last = scrollY
      }
      const under = dark.find((section) => {
        const { top, bottom } = section.getBoundingClientRect()
        return top <= 30 && bottom > 30
      })
      setTone(under?.getAttribute('data-tone') ?? '')
    }
    onScroll()
    addEventListener('scroll', onScroll, { passive: true })
    return () => removeEventListener('scroll', onScroll)
  }, [])

  useEffect(() => {
    if (!open) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      setOpen(false)
      button.current?.focus()
    }
    const wide = matchMedia('(min-width: 761px)')
    const onWide = () => setOpen(false)
    addEventListener('keydown', onKey)
    wide.addEventListener('change', onWide)
    return () => {
      removeEventListener('keydown', onKey)
      wide.removeEventListener('change', onWide)
    }
  }, [open])

  return (
    <header className={`nav ${away && !open ? 'away' : ''}`} data-on={open ? 'ink' : tone}>
      {/* biome-ignore lint/a11y/useValidAnchor: it is a real link that also closes the menu */}
      <a className="brand" href="#top" onClick={() => setOpen(false)}>
        Agent Undo
      </a>
      <nav aria-label="Main" className="wide">
        {LINKS.map(({ href, label }) => (
          <a key={href} href={href}>
            <span>{label}</span>
          </a>
        ))}
        <a href={REPO} className="git">
          <GitHub /> GitHub
        </a>
      </nav>
      <button
        ref={button}
        type="button"
        className="menu"
        aria-expanded={open}
        aria-controls="menu"
        onClick={() => setOpen(!open)}
      >
        {open ? 'Close' : 'Menu'}
      </button>
      <AnimatePresence>
        {open && (
          <motion.nav
            id="menu"
            aria-label="Menu"
            className="sheet"
            initial={{ clipPath: 'inset(0 0 100% 0)' }}
            animate={{ clipPath: 'inset(0 0 0% 0)' }}
            exit={{ clipPath: 'inset(0 0 100% 0)' }}
            transition={{ duration: 0.45, ease: [0.2, 0.8, 0.2, 1] }}
          >
            {[...LINKS, { href: REPO, label: 'GitHub' }].map(({ href, label }, i) => (
              <motion.a
                key={href}
                href={href}
                onClick={() => setOpen(false)}
                initial={{ rotateX: -90, opacity: 0 }}
                animate={{ rotateX: 0, opacity: 1 }}
                transition={{ type: 'spring', stiffness: 260, damping: 20, delay: 0.08 + i * 0.05 }}
              >
                {label}
              </motion.a>
            ))}
          </motion.nav>
        )}
      </AnimatePresence>
    </header>
  )
}
