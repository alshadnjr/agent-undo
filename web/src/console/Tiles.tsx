import type { CSSProperties } from 'react'
import type { Status } from '../../../src/core/types.ts'

const MOST = 48

/** One small domino per row. They fall when the change goes ahead, and stand up when it is undone. */
export function Tiles({ total, status }: { total: number; status: Status }) {
  const shown = Math.min(Math.max(total, 1), MOST)
  return (
    <div className={`tiles ${status}`} aria-hidden="true">
      {Array.from({ length: shown }, (_, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: identical tiles in a fixed order
        <i key={i} style={{ '--i': i } as CSSProperties} />
      ))}
    </div>
  )
}
