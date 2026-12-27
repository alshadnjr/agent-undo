import type { CSSProperties, ElementType } from 'react'

/** Text whose letters can tip over like dominoes. Screen readers get it as plain text. */
export function Falling({
  as: Tag,
  text,
  down,
  className = '',
}: {
  as: ElementType
  text: string
  down: boolean
  className?: string
}) {
  let index = 0
  return (
    <Tag className={`falling ${down ? 'down' : ''} ${className}`}>
      <span className="hidden">{text}</span>
      <span aria-hidden="true">
        {text.split(' ').map((word, w) => (
          <span key={w}>
            <span className="word">
              {[...word].map((letter, i) => (
                <span key={i} className="letter" style={{ '--i': index++ } as CSSProperties}>
                  {letter}
                </span>
              ))}
            </span>{' '}
          </span>
        ))}
      </span>
    </Tag>
  )
}
