/** Where a domino stands, and which way it falls. */
export interface Place {
  x: number
  z: number
  /** The direction it falls in, in radians. Zero is along x. */
  turn: number
  /** When it starts to fall, in seconds after the first push. Infinity means never. */
  delay: number
  /** The last one in a line has nothing to lean on, so it lands flat. */
  last?: boolean
}

export interface Layout {
  places: Place[]
  /** How long until every domino has landed. */
  duration: number
}

export const DOMINO = { width: 1, height: 1.9, depth: 0.3 }
export const FALL_TIME = 0.42
const GAP = 0.05

type Point = [number, number]

/** Walks along a path and sets out `count` dominoes at even distances. */
function line(path: Point[], count: number, start: number, closed = false): Place[] {
  const lengths = [0]
  for (let i = 1; i < path.length; i++) {
    lengths.push(lengths[i - 1]! + Math.hypot(path[i]![0] - path[i - 1]![0], path[i]![1] - path[i - 1]![1]))
  }
  const total = lengths.at(-1)!
  const at = (distance: number): Point => {
    const d = Math.min(Math.max(distance, 0), total)
    let i = lengths.findIndex((length) => length >= d)
    if (i < 1) i = 1
    const part = (d - lengths[i - 1]!) / (lengths[i]! - lengths[i - 1]! || 1)
    const [a, b] = [path[i - 1]!, path[i]!]
    return [a[0] + (b[0] - a[0]) * part, a[1] + (b[1] - a[1]) * part]
  }
  const step = total / (closed ? count : count - 1)
  return Array.from({ length: count }, (_, i) => {
    const d = i * step
    const [x, z] = at(d)
    // Looking a little both ways rounds off sharp corners.
    const [ax, az] = at(d - 0.35)
    const [bx, bz] = at(d + 0.35)
    return { x, z, turn: Math.atan2(bz - az, bx - ax), delay: start + i * GAP, last: i === count - 1 }
  })
}

function arc(cx: number, cz: number, rx: number, rz: number, from: number, to: number, steps = 40): Point[] {
  return Array.from({ length: steps + 1 }, (_, i) => {
    const a = from + ((to - from) * i) / steps
    return [cx + Math.cos(a) * rx, cz + Math.sin(a) * rz]
  })
}

const layout = (places: Place[]): Layout => ({
  places,
  duration: Math.max(...places.map((p) => (p.delay === Infinity ? 0 : p.delay))) + FALL_TIME,
})

const H = 10
const HALF = Math.PI / 2
/** Each letter is one stroke, about 8 wide and 10 tall, starting at its own left edge. */
const LETTERS: { path: Point[]; width: number; count: number; closed?: boolean }[] = [
  { path: [[0, 0], [0, 6], ...arc(3.6, 6, 3.6, 4, Math.PI, 0), [7.2, 0]], width: 7.2, count: 37 },
  {
    path: [
      [0, H],
      [0, 0],
      [7, H],
      [7, 0],
    ],
    width: 7,
    count: 44,
  },
  { path: [[0, H], [0, 0], [2.6, 0], ...arc(2.6, 5, 4.8, 5, -HALF, HALF), [0.8, H]], width: 7.4, count: 39 },
  { path: arc(4.1, 5, 4.1, 5, -HALF, Math.PI * 1.5), width: 8.2, count: 36, closed: true },
]
export const COUNT = LETTERS.reduce((sum, letter) => sum + letter.count, 0)

/** The word UNDO, on one line, or on two where the screen is tall. */
export function word(tall: boolean): Layout {
  const between = 3
  const places: Place[] = []
  let x = 0
  let z = 0
  LETTERS.forEach((letter, i) => {
    if (tall && i === 2) {
      x = 0
      z = H + between
    }
    const path = letter.path.map(([px, pz]): Point => [px + x, pz + z])
    places.push(...line(path, letter.count, i * 0.32, letter.closed))
    x += letter.width + between
  })
  return centred(layout(places))
}

export interface Rows {
  /** True for each customer that the delete would take. */
  customers: boolean[]
  orders: boolean[]
}

/** One domino per row: the ones that would go wind through the middle, the rest stand to the side. */
export function table({ customers, orders }: Rows, tall: boolean): Layout {
  const doomed = [...customers, ...orders].flatMap((gone, i) => (gone ? [i] : []))
  const safe = [...customers, ...orders].flatMap((gone, i) => (gone ? [] : [i]))
  const places: Place[] = new Array(customers.length + orders.length)

  // A line that snakes back and forth.
  const lanes = tall ? 5 : 4
  const pitch = 3.4
  const span = (doomed.length * 0.8 - (lanes - 1) * pitch * HALF) / lanes
  const path: Point[] = []
  for (let lane = 0; lane < lanes; lane++) {
    const z = lane * pitch
    const right = lane % 2 === 0
    path.push(right ? [0, z] : [span, z], right ? [span, z] : [0, z])
    if (lane < lanes - 1) {
      const turn = arc(right ? span : 0, z + pitch / 2, pitch / 2, pitch / 2, -HALF, HALF, 14)
      path.push(...(right ? turn : turn.map(([x, tz]): Point => [-x, tz])))
    }
  }
  line(path, doomed.length, 0).forEach((place, i) => {
    places[doomed[i]!] = place
  })

  const across = tall ? 13 : 20
  const width = span + pitch
  safe.forEach((index, i) => {
    places[index] = {
      x: -pitch / 2 + ((i % across) + 0.5) * (width / across),
      z: lanes * pitch + 0.6 + Math.floor(i / across) * 2.3,
      turn: HALF,
      delay: Infinity,
    }
  })
  return centred(layout(places))
}

/** An undo arrow, drawn with a double line. */
export function arrow(): Layout {
  const wing = 9
  const body = COUNT - wing * 4
  const outer = Math.round((body * 9) / 16)
  const start = Math.PI * 0.62
  const land = Math.max(outer, body - outer) * GAP
  const head = (drop: number) => [
    ...line(
      [
        [-8, 4.4 + drop],
        [-13, -0.6 + drop],
      ],
      wing,
      land + drop * 0.1,
    ),
    ...line(
      [
        [-8, 4.4 + drop],
        [-3, -0.6 + drop],
      ],
      wing,
      land + drop * 0.1,
    ),
  ]
  return centred(
    layout([
      ...line(arc(0, 0, 9, 9, start, -Math.PI, 90), outer, 0),
      ...line(arc(0, 0, 7, 7, start, -Math.PI, 90), body - outer, 0),
      ...head(0),
      ...head(1.9),
    ]),
  )
}

function centred(made: Layout): Layout {
  const xs = made.places.map((p) => p.x)
  const zs = made.places.map((p) => p.z)
  const cx = (Math.min(...xs) + Math.max(...xs)) / 2
  const cz = (Math.min(...zs) + Math.max(...zs)) / 2
  return { ...made, places: made.places.map((p) => ({ ...p, x: p.x - cx, z: p.z - cz })) }
}
