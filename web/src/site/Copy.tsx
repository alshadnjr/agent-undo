import { useEffect, useState } from 'react'

export function Copy({ text, label }: { text: string; label: string }) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle')
  useEffect(() => {
    if (state === 'idle') return
    const timer = setTimeout(() => setState('idle'), 1800)
    return () => clearTimeout(timer)
  }, [state])
  const copy = () =>
    navigator.clipboard.writeText(text).then(
      () => setState('copied'),
      () => setState('failed'),
    )
  return (
    <div className="copy">
      <pre>
        <code>{text}</code>
      </pre>
      <button type="button" className="push" onClick={copy} aria-label={`Copy ${label}`}>
        {{ idle: 'Copy', copied: 'Copied', failed: 'Select it' }[state]}
      </button>
      <span className="hidden" role="status">
        {state === 'copied' ? 'Copied' : ''}
      </span>
    </div>
  )
}
