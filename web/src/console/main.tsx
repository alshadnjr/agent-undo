import '@fontsource-variable/gabarito'
import '@fontsource-variable/spline-sans-mono'
import { useEffect, useMemo, useState } from 'react'
import { createRoot } from 'react-dom/client'
import '../shared/base.css'
import './page.css'
import { Console } from './Console.tsx'
import type { Snapshot } from './client.ts'
import { serverClient } from './client.ts'
import { count } from './words.ts'

function Page() {
  const client = useMemo(serverClient, [])
  const [waiting, setWaiting] = useState(0)
  useEffect(
    () => client.subscribe(({ actions }) => setWaiting(actions.filter((a) => a.status === 'pending').length)),
    [client],
  )
  useEffect(() => {
    document.title = waiting ? `(${waiting}) Agent Undo` : 'Agent Undo'
  }, [waiting])
  return (
    <>
      <header className="bar">
        <h1>Agent Undo</h1>
        <p>{waiting ? `${count(waiting, 'change')} waiting for you` : 'Nothing is waiting for you'}</p>
      </header>
      <main>
        <Console client={client} empty={(snapshot) => <Welcome snapshot={snapshot} />} />
      </main>
    </>
  )
}

function Welcome({ snapshot: { mcp, handles, untracked } }: { snapshot: Snapshot }) {
  const covers = [handles.database && 'your database', handles.files && 'your folder'].filter(Boolean).join(' and ')
  return (
    <div className="welcome">
      <h2>Ready for your agent</h2>
      <p>Agent Undo is looking after {covers}. Changes show up here as soon as an agent asks for one.</p>
      {mcp && (
        <>
          <p>To connect Claude Code, run:</p>
          <pre>claude mcp add --transport http agent-undo {mcp}</pre>
          <p>For any other agent that speaks MCP, use this address:</p>
          <pre>{mcp}</pre>
        </>
      )}
      {untracked.length > 0 && (
        <p>
          Changes to these tables will be refused, because they have no primary key or belong to another user:{' '}
          {untracked.join(', ')}.
        </p>
      )}
    </div>
  )
}

createRoot(document.getElementById('root')!).render(<Page />)
