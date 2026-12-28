import { AnimatePresence, MotionConfig, motion } from 'motion/react'
import { useEffect, useId, useRef, useState } from 'react'
import type { Action, Problem, Status } from '../../../src/core/types.ts'
import type { Client, Snapshot, Verb } from './client.ts'
import './console.css'
import { Preview } from './Preview.tsx'
import { Tiles } from './Tiles.tsx'
import { ago, count, effect, plain, STATUS, title } from './words.ts'

type Filter = 'all' | 'pending' | 'applied' | 'undone'
const FILTERS: { value: Filter; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'pending', label: 'Waiting' },
  { value: 'applied', label: 'Approved' },
  { value: 'undone', label: 'Undone' },
]

/** The screen where a person decides. The same one runs on the website and on your computer. */
export function Console({ client, empty }: { client: Client; empty: (snapshot: Snapshot) => React.ReactNode }) {
  const [snapshot, setSnapshot] = useState<Snapshot>()
  const [chosen, setChosen] = useState<string>()
  const [filter, setFilter] = useState<Filter>('all')
  useEffect(() => client.subscribe(setSnapshot), [client])

  const actions = snapshot?.actions ?? []
  const waiting = actions.filter((action) => action.status === 'pending')
  const selected = actions.find((action) => action.id === chosen)

  // Moves on to the next waiting change, but never away from one that still needs an answer.
  const next = waiting.at(-1)?.id
  const settled = selected?.status !== 'pending'
  const seen = useRef<string>(undefined)
  useEffect(() => {
    if (next && next !== seen.current && settled) setChosen(next)
    if (next) seen.current = next
  }, [next, settled])

  if (!snapshot) return <p className="console-empty">Connecting.</p>
  const listed = actions.filter((action) => filter === 'all' || action.status === filter)

  return (
    <MotionConfig reducedMotion="user" transition={{ type: 'spring', stiffness: 420, damping: 34 }}>
      <div className="console">
        <p className="hidden" role="status">
          {waiting.length ? `${count(waiting.length, 'change')} waiting for you` : 'Nothing is waiting for you'}
        </p>
        {!snapshot.connected && (
          <p className="offline" role="alert">
            The connection dropped. Check that Agent Undo is still running in the terminal.
          </p>
        )}
        {actions.length === 0 ? (
          <div className="console-empty">{empty(snapshot)}</div>
        ) : (
          <>
            <div className="history">
              <fieldset className="filters">
                <legend className="hidden">Show</legend>
                {FILTERS.map(({ value, label }) => {
                  const total = value === 'all' ? actions.length : actions.filter((a) => a.status === value).length
                  return (
                    <button key={value} type="button" aria-pressed={filter === value} onClick={() => setFilter(value)}>
                      {label} <span>{total}</span>
                      {filter === value && <motion.i layoutId="filter" />}
                    </button>
                  )
                })}
              </fieldset>
              <ol>
                <AnimatePresence initial={false} mode="popLayout">
                  {listed.map((action) => (
                    <motion.li
                      key={action.id}
                      layout="position"
                      initial={{ opacity: 0, rotateX: -70 }}
                      animate={{ opacity: 1, rotateX: 0 }}
                      exit={{ opacity: 0 }}
                    >
                      <button
                        type="button"
                        className="entry"
                        aria-current={action.id === selected?.id}
                        onClick={() => setChosen(action.id)}
                      >
                        <code>{title(action.request)}</code>
                        <span className={`status ${action.status}`}>
                          {action.automatic && action.status === 'applied' ? 'Approved by rule' : STATUS[action.status]}
                        </span>
                        <span className="when">{ago(action.undoneAt ?? action.decidedAt ?? action.createdAt)}</span>
                      </button>
                    </motion.li>
                  ))}
                </AnimatePresence>
              </ol>
              {listed.length === 0 && <p className="aside">None yet.</p>}
            </div>
            {selected ? (
              <Detail key={selected.id} action={selected} actions={actions} client={client} />
            ) : (
              <p className="console-empty">Pick a change to see what it did.</p>
            )}
          </>
        )}
      </div>
    </MotionConfig>
  )
}

const HEADLINE: Record<Status, string> = {
  pending: 'The agent wants to do this',
  applied: 'This happened',
  undone: 'This was undone',
  blocked: 'You blocked this',
  refused: 'Agent Undo refused this',
}

function Detail({ action, actions, client }: { action: Action; actions: Action[]; client: Client }) {
  const [busy, setBusy] = useState<Verb>()
  const [failure, setFailure] = useState<Problem>()
  const [note, setNote] = useState('')
  const field = useId()
  const { request, status, reason, preview } = action
  const problem = action.problem ?? failure
  const later =
    status === 'applied'
      ? actions.filter((a) => a.id !== action.id && a.status === 'applied' && a.decidedAt! >= action.decidedAt!).length
      : 0

  async function decide(verb: Verb) {
    setBusy(verb)
    setFailure(undefined)
    setFailure(await client.decide(action.id, verb, note.trim() || undefined))
    setBusy(undefined)
  }

  return (
    <motion.article className="detail" initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }}>
      <header>
        <h2>{action.automatic && status === 'applied' ? 'This was approved by your rule' : HEADLINE[status]}</h2>
        {reason && (
          <p className="reason">
            It says: <q>{plain(reason)}</q>
          </p>
        )}
        {request.kind === 'sql' ? (
          <pre className="sql">{plain(request.sql.trim())}</pre>
        ) : (
          <pre className="sql">
            {request.kind === 'move' ? plain(`Move ${request.from}\nto   ${request.to}`) : title(request)}
          </pre>
        )}
      </header>

      {preview && (
        <div className="outcome">
          <Tiles
            total={preview.kind === 'drop' ? preview.tables.reduce((n, t) => n + t.rowCount, 0) : action.size}
            status={status}
          />
          <p className="effect">{effect(action)}</p>
        </div>
      )}

      {problem && (
        <motion.div className="problem" role="alert" initial={{ opacity: 0, y: -6 }} animate={{ opacity: 1, y: 0 }}>
          <p>{plain(problem.message)}</p>
          {problem.items && (
            <ul>
              {problem.items.map((item) => (
                <li key={item}>{plain(item)}</li>
              ))}
            </ul>
          )}
        </motion.div>
      )}

      <div className="decide">
        {status === 'pending' && (
          <>
            <button type="button" className="push light" disabled={Boolean(busy)} onClick={() => decide('approve')}>
              {busy === 'approve' ? 'Running' : 'Approve'}
            </button>
            <button type="button" className="push line" disabled={Boolean(busy)} onClick={() => decide('block')}>
              Block
            </button>
            <label htmlFor={field} className="hidden">
              A note for the agent, if you block it
            </label>
            <input
              id={field}
              value={note}
              maxLength={500}
              onChange={(event) => setNote(event.target.value)}
              placeholder="Tell the agent why, if you block it"
            />
          </>
        )}
        {status === 'applied' && (
          <button type="button" className="push light" disabled={Boolean(busy)} onClick={() => decide('undo')}>
            {busy === 'undo' ? 'Undoing' : 'Undo'}
          </button>
        )}
        {status === 'undone' && (
          <button type="button" className="push line" disabled={Boolean(busy)} onClick={() => decide('redo')}>
            {busy === 'redo' ? 'Running' : 'Do it again'}
          </button>
        )}
        {later > 0 && (
          <button type="button" className="push line" disabled={Boolean(busy)} onClick={() => decide('undo-back-to')}>
            Undo this and the {later === 1 ? 'change' : `${later} changes`} after it
          </button>
        )}
        {status === 'blocked' && (
          <p className="aside">{action.note ? `You said: ${action.note}` : 'Nothing was changed.'}</p>
        )}
        {status === 'refused' && <p className="aside">Nothing was changed.</p>}
      </div>

      {preview && <Preview preview={preview} />}
    </motion.article>
  )
}
