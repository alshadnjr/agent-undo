export interface Line {
  kind: 'same' | 'gone' | 'new' | 'skip'
  text: string
}

const AROUND = 3
const TOO_LONG = 2000

/** Compares two texts line by line, and leaves out long stretches that did not change. */
export function lines(before: string, after: string): Line[] {
  const [a, b] = [split(before), split(after)]
  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) start++
  let end = 0
  while (end < a.length - start && end < b.length - start && a.at(-1 - end) === b.at(-1 - end)) end++
  const all: Line[] = [
    ...a.slice(0, start).map((text): Line => ({ kind: 'same', text })),
    ...middle(a.slice(start, a.length - end), b.slice(start, b.length - end)),
    ...a.slice(a.length - end).map((text): Line => ({ kind: 'same', text })),
  ]
  const near = all.map((_, i) =>
    all.slice(Math.max(0, i - AROUND), i + AROUND + 1).some((line) => line.kind !== 'same'),
  )
  const shown: Line[] = []
  for (let i = 0; i < all.length; i++) {
    if (near[i]) shown.push(all[i]!)
    else if (shown.at(-1)?.kind !== 'skip') shown.push({ kind: 'skip', text: '...' })
  }
  return shown
}

const split = (text: string) => (text === '' ? [] : text.replace(/\n$/, '').split('\n'))

/** The longest common subsequence. Falls back to "all of this became all of that" for huge edits. */
function middle(a: string[], b: string[]): Line[] {
  const gone = (text: string): Line => ({ kind: 'gone', text })
  const added = (text: string): Line => ({ kind: 'new', text })
  if (a.length > TOO_LONG || b.length > TOO_LONG) return [...a.map(gone), ...b.map(added)]
  const longest = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1))
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      longest[i]![j] = a[i] === b[j] ? longest[i + 1]![j + 1]! + 1 : Math.max(longest[i + 1]![j]!, longest[i]![j + 1]!)
    }
  }
  const result: Line[] = []
  let [i, j] = [0, 0]
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      result.push({ kind: 'same', text: a[i++]! })
      j++
    } else if (j >= b.length || (i < a.length && longest[i + 1]![j]! >= longest[i]![j + 1]!)) result.push(gone(a[i++]!))
    else result.push(added(b[j++]!))
  }
  return result
}
