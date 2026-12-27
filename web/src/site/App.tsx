import gsap from 'gsap'
import { ScrollTrigger } from 'gsap/ScrollTrigger'
import Lenis from 'lenis'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Copy } from './Copy.tsx'
import { Falling } from './Falling.tsx'
import { Back, GitHub } from './Icons.tsx'
import { AGENTS, AUTHOR, COMMANDS, REPO } from './links.ts'
import { Nav } from './Nav.tsx'
import { Playground } from './Playground.tsx'
import recorded from './recorded.json'
import { sectionLinks } from './sections.ts'
import { LOST, STEPS, Stage, TOTAL } from './stage.ts'

gsap.registerPlugin(ScrollTrigger)

const STORY = [
  {
    title: 'The agent asks',
    body: <>“{recorded.reason}” It sounds fine, and an approval box usually shows you no more than this.</>,
  },
  {
    title: 'You see what would go',
    body: (
      <>
        {LOST.customers} customers, plus the {LOST.orders} orders that belong to them. Agent Undo ran the change, wrote
        down every row it touched, and rolled it back.
      </>
    ),
  },
  {
    title: 'You decide',
    body: <>Block it, and nothing happens. But it’s late, and you press Approve.</>,
  },
  {
    title: 'You take it back',
    body: <>Undo puts back the same rows with the same values, and their orders too.</>,
  },
]

const CHECKS = [
  {
    title: 'Every row is accounted for',
    body: 'Postgres keeps its own count of the rows it writes. If Agent Undo’s record is even one row short, the change is cancelled.',
  },
  {
    title: 'You get what you approved',
    body: 'If the data has moved on and the change would now do something else, it stops and shows you a new preview.',
  },
  {
    title: 'Undo never overwrites',
    body: 'If someone has edited one of the rows since, undo stops, tells you which row, and leaves everything as it is.',
  },
]

const LIMITS = [
  {
    title: 'It can take back',
    items: [
      'INSERT, UPDATE, DELETE and MERGE, with everything that cascades and triggers set off',
      'DROP TABLE, with the rows, indexes and links to other tables',
      'Files that an agent writes, moves or deletes',
    ],
  },
  {
    title: 'It refuses',
    items: [
      'TRUNCATE, ALTER and other commands it couldn’t undo',
      'Changes to a table that has no primary key',
      'More than 10,000 rows at once, unless you raise the limit',
    ],
  },
  {
    title: 'It can’t help with',
    items: [
      'Emails, payments and anything else outside the database and the folder',
      'An agent that has another way in. Give it these tools instead of your database password',
    ],
  },
]

export function App() {
  const canvas = useRef<HTMLCanvasElement>(null)
  const spill = useRef<HTMLDivElement>(null)
  const hero = useRef<HTMLElement>(null)
  const story = useRef<HTMLElement>(null)
  const end = useRef<HTMLElement>(null)
  const page = useRef<HTMLDivElement>(null)
  const stage = useRef<Stage>(undefined)
  const [fallen, setFallen] = useState(false)
  const [step, setStep] = useState(0)
  const [standing, setStanding] = useState(TOTAL)
  const [ready, setReady] = useState<'loading' | 'yes' | 'flat'>('loading')

  useEffect(() => {
    const still = matchMedia('(prefers-reduced-motion: reduce)').matches
    const made = new Stage(
      { canvas: canvas.current!, spill: spill.current!, hero: hero.current!, story: story.current!, end: end.current! },
      { onStep: setStep, onStanding: setStanding, onFallen: setFallen },
      still,
    )
    stage.current = made
    void made.load().then((worked) => setReady(worked ? 'yes' : 'flat'))

    // One clock for everything: scrolling, tweens and 3D.
    const lenis = still ? undefined : new Lenis({ lerp: 0.12 })
    lenis?.on('scroll', ScrollTrigger.update)
    const links = sectionLinks(lenis)
    const tick = (time: number, delta: number) => {
      lenis?.raf(time * 1000)
      made.tick(delta / 1000)
    }
    gsap.ticker.add(tick)
    gsap.ticker.lagSmoothing(0)

    // The playground changes the height of the page, so measure again when that happens.
    const watcher = new ResizeObserver(() => {
      made.measure()
      ScrollTrigger.refresh()
      links.moved()
    })
    watcher.observe(page.current!)
    watcher.observe(canvas.current!)
    return () => {
      watcher.disconnect()
      links.stop()
      gsap.ticker.remove(tick)
      lenis?.destroy()
      made.dispose()
    }
  }, [])

  useLayoutEffect(() => {
    const context = gsap.context(() => {
      gsap.matchMedia().add('(prefers-reduced-motion: no-preference)', () => {
        const scrub = (trigger: Element, start: string, stop: string) => ({ trigger, start, end: stop, scrub: true })
        gsap.to('.hero-copy', {
          yPercent: -28,
          ease: 'none',
          scrollTrigger: scrub(hero.current!, 'top top', 'bottom top'),
        })
        for (const wall of gsap.utils.toArray<HTMLElement>('.wall')) {
          const opens = wall.classList.contains('opens')
          gsap.fromTo(
            wall.children,
            { scaleY: opens ? 1 : 0 },
            {
              scaleY: opens ? 0 : 1,
              ease: 'none',
              stagger: 0.09,
              duration: 0.5,
              scrollTrigger: opens ? scrub(wall, 'top 90%', 'bottom 40%') : scrub(wall, 'top bottom', 'bottom 45%'),
            },
          )
        }
        for (const title of gsap.utils.toArray<HTMLElement>('.rise')) {
          gsap.fromTo(
            title.querySelectorAll('.letter'),
            { rotate: 84, opacity: 0 },
            {
              rotate: 0,
              opacity: 1,
              ease: 'back.out(1.5)',
              stagger: 0.03,
              duration: 0.5,
              scrollTrigger: scrub(title, 'top 94%', 'top 52%'),
            },
          )
        }
        for (const card of gsap.utils.toArray<HTMLElement>('.check')) {
          gsap.fromTo(
            card,
            { rotateX: 82 },
            { rotateX: 0, ease: 'back.out(1.2)', scrollTrigger: scrub(card, 'top 100%', 'top 60%') },
          )
        }
        gsap.fromTo(
          '.limits li',
          { y: 34, opacity: 0 },
          {
            y: 0,
            opacity: 1,
            stagger: 0.12,
            ease: 'power2.out',
            scrollTrigger: scrub(document.querySelector('.limits')!, 'top 88%', 'top 30%'),
          },
        )
      })
    }, page)
    return () => context.revert()
  }, [])

  function onMove(event: React.PointerEvent<HTMLElement>) {
    if (event.pointerType === 'touch') return
    const over = stage.current?.point(event.clientX, event.clientY)
    event.currentTarget.style.cursor = over && !(event.target as Element).closest('a, button, pre') ? 'pointer' : ''
  }
  function onPress(event: React.MouseEvent) {
    if ((event.target as Element).closest('a, button, pre, input')) return
    stage.current?.push(event.clientX, event.clientY)
  }
  const touch = { onPointerMove: onMove, onPointerLeave: () => stage.current?.unpoint(), onClick: onPress }

  return (
    <div ref={page} id="top">
      <a className="skip" href="#main">
        Skip to the content
      </a>
      <Nav />
      <div className="table" aria-hidden="true">
        <div className="spill" ref={spill} />
        <canvas ref={canvas} className={ready} />
        {ready === 'flat' && <img className="still" src="./undo.webp" alt="" />}
      </div>

      <main id="main">
        {/* The dominoes are an extra. Everything they do is also on the button. */}
        <section className="hero" ref={hero} {...touch}>
          <div className="hero-copy">
            <Falling as="h1" text="An undo button for AI agents" down={fallen} />
            <div className="hero-side">
              <p>
                See exactly what an agent is about to change in your Postgres database or your files. Approve it or
                block it. If it still turns out wrong, undo it.
              </p>
              <div className="buttons">
                <Magnetic>
                  <button
                    type="button"
                    className="push big"
                    onClick={() => (fallen ? stage.current?.undo() : stage.current?.push())}
                  >
                    {fallen ? (
                      <>
                        <Back /> Undo
                      </>
                    ) : (
                      'Let the agent loose'
                    )}
                  </button>
                </Magnetic>
                <a className="push line big" href={REPO}>
                  <GitHub />
                  <span>
                    <span className="long">View on </span>GitHub
                  </span>
                </a>
              </div>
            </div>
          </div>
        </section>

        <section className="story" id="how" ref={story} aria-label="How it works">
          <div className="scene">
            <div className="tally" aria-hidden="true">
              <Count value={standing} />
              <span>of {TOTAL} rows</span>
            </div>
            <ol className="steps">
              {STORY.map(({ title, body }, i) => (
                <li key={title} className={i === step ? 'now' : i < step ? 'past' : 'next'}>
                  <Falling as="h2" text={title} down={i !== step} />
                  <p>{body}</p>
                  {i === 0 && <pre>{recorded.sql}</pre>}
                </li>
              ))}
            </ol>
            <div className="progress" aria-hidden="true">
              {STEPS.map((from, i) => (
                <i key={from} className={i <= step ? 'on' : ''} />
              ))}
            </div>
          </div>
        </section>

        <Wall colour="ink" />
        <section className="try" id="try" data-tone="ink">
          <div className="intro">
            <Falling as="h2" className="rise" text="Your turn to decide" down={false} />
            <p>
              This is the real engine with a real Postgres, both running in this tab. Only the agent is pretend. It’s
              about to make four mistakes, and it waits for you each time.
            </p>
          </div>
          <Playground />
        </section>

        <section className="checks" data-tone="tile">
          <Falling as="h2" className="rise" text="Three checks before anything is final" down={false} />
          <ul>
            {CHECKS.map(({ title, body }, i) => (
              <li key={title} className="check">
                <Pips count={i + 1} />
                <div>
                  <h3>{title}</h3>
                  <p>{body}</p>
                </div>
              </li>
            ))}
          </ul>
        </section>

        <section className="limits" id="limits" data-tone="tile">
          <Falling as="h2" className="rise" text="A seatbelt, not a locked door" down={false} />
          <div>
            {LIMITS.map(({ title, items }) => (
              <section key={title}>
                <h3>{title}</h3>
                <ul>
                  {items.map((item) => (
                    <li key={item}>{item}</li>
                  ))}
                </ul>
              </section>
            ))}
          </div>
        </section>
        <Wall colour="tile" opens />

        <section className="install" id="install" ref={end} {...touch}>
          <div>
            <Falling as="h2" className="rise" text="Try it on your computer" down={false} />
            <p>
              You need Node 22 or newer. The demo has its own database, so there is nothing to set up, and nothing of
              yours is touched.
            </p>
            <Copy text={COMMANDS.demo} label="the demo command" />
            <h3>Then use it on your own database</h3>
            <p>
              Add <code>--folder .</code> to cover files as well.
            </p>
            <Copy text={COMMANDS.start} label="the start command" />
            <Agents />
          </div>
        </section>
      </main>

      <footer>
        <p>
          Made by <a href={AUTHOR}>Alshadh</a>. Free and open source under the MIT licence.
        </p>
        <a href={REPO}>GitHub</a>
      </footer>
    </div>
  )
}

/** Follows the pointer a little. Only for a mouse, and only when motion is welcome. */
function Magnetic({ children }: { children: React.ReactNode }) {
  const box = useRef<HTMLSpanElement>(null)
  useEffect(() => {
    const element = box.current!
    if (!matchMedia('(hover: hover) and (prefers-reduced-motion: no-preference)').matches) return
    const x = gsap.quickTo(element, 'x', { duration: 0.5, ease: 'power3.out' })
    const y = gsap.quickTo(element, 'y', { duration: 0.5, ease: 'power3.out' })
    const onMove = (event: PointerEvent) => {
      const { left, top, width, height } = element.getBoundingClientRect()
      x((event.clientX - left - width / 2) * 0.22)
      y((event.clientY - top - height / 2) * 0.28)
    }
    const onLeave = () => {
      x(0)
      y(0)
    }
    element.addEventListener('pointermove', onMove)
    element.addEventListener('pointerleave', onLeave)
    return () => {
      element.removeEventListener('pointermove', onMove)
      element.removeEventListener('pointerleave', onLeave)
    }
  }, [])
  return (
    <span className="magnetic" ref={box}>
      {children}
    </span>
  )
}

/** Digits that roll like a counter. */
function Count({ value }: { value: number }) {
  return (
    <strong>
      {String(value)
        .padStart(3, ' ')
        .split('')
        .map((digit, i) => (
          <span key={i} className="wheel">
            {digit === ' ' ? (
              '\u00a0'
            ) : (
              <span style={{ transform: `translateY(${-10 * Number(digit)}%)` }}>
                {Array.from({ length: 10 }, (_, n) => (
                  <i key={n}>{n}</i>
                ))}
              </span>
            )}
          </span>
        ))}
    </strong>
  )
}

/** A row of slabs that close over the scene, or open onto it, as you scroll. */
function Wall({ colour, opens = false }: { colour: string; opens?: boolean }) {
  return (
    <div className={`wall ${colour} ${opens ? 'opens' : ''}`} aria-hidden="true">
      {Array.from({ length: 14 }, (_, i) => (
        <i key={i} />
      ))}
    </div>
  )
}

function Pips({ count }: { count: number }) {
  const spots =
    {
      1: [[1, 1]],
      2: [
        [0, 0],
        [2, 2],
      ],
      3: [
        [0, 0],
        [1, 1],
        [2, 2],
      ],
    }[count] ?? []
  return (
    <svg className="pips" viewBox="0 0 60 60" aria-hidden="true">
      {spots.map(([x, y]) => (
        <circle key={`${x}${y}`} cx={12 + x! * 18} cy={12 + y! * 18} r="7" />
      ))}
    </svg>
  )
}

function Agents() {
  const [index, setIndex] = useState(0)
  const tabs = useRef<(HTMLButtonElement | null)[]>([])
  const agent = AGENTS[index]!
  const onKey = (event: React.KeyboardEvent) => {
    const move = { ArrowRight: 1, ArrowLeft: -1 }[event.key]
    if (!move) return
    event.preventDefault()
    const next = (index + move + AGENTS.length) % AGENTS.length
    setIndex(next)
    tabs.current[next]?.focus()
  }
  return (
    <>
      <h3 id="connect">Connect your agent</h3>
      <div className="tabs" role="tablist" aria-labelledby="connect" onKeyDown={onKey}>
        {AGENTS.map(({ name }, i) => (
          <button
            key={name}
            ref={(element) => {
              tabs.current[i] = element
            }}
            type="button"
            role="tab"
            id={`tab-${i}`}
            aria-selected={i === index}
            aria-controls="agent"
            tabIndex={i === index ? 0 : -1}
            onClick={() => setIndex(i)}
          >
            {name}
          </button>
        ))}
      </div>
      <div role="tabpanel" id="agent" aria-labelledby={`tab-${index}`}>
        <p>{agent.how}</p>
        <Copy key={agent.name} text={agent.text} label={`the setup for ${agent.name}`} />
      </div>
    </>
  )
}
