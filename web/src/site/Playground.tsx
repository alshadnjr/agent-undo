import { useCallback, useState } from 'react'
import { Console } from '../console/Console.tsx'
import type { Client } from '../console/client.ts'

type State = 'idle' | 'loading' | 'failed' | { client: Client; run: number }

/** The real engine and the real console, with a pretend agent. Loads only when asked to. */
export function Playground() {
  const [state, setState] = useState<State>('idle')
  const start = useCallback(async () => {
    const run = typeof state === 'object' ? state.run + 1 : 1
    setState('loading')
    try {
      const { localClient } = await import('../console/local.ts')
      setState({ client: await localClient(1100), run })
    } catch {
      setState('failed')
    }
  }, [state])

  return (
    <div className="play">
      {typeof state === 'object' ? (
        <>
          <Console key={state.run} client={state.client} empty={() => <p>The agent is thinking.</p>} />
          <button type="button" className="again" onClick={start}>
            Start again with a fresh shop
          </button>
        </>
      ) : (
        <div className="idle">
          <button type="button" className="push light big" onClick={start} disabled={state === 'loading'}>
            {state === 'loading' ? 'Starting Postgres' : 'Start the agent'}
          </button>
          <p role="status">
            {state === 'failed'
              ? "Postgres couldn't start in this browser. The demo command further down does the same thing on your computer."
              : 'Downloads about 5 MB. Nothing leaves this tab.'}
          </p>
        </div>
      )}
    </div>
  )
}
