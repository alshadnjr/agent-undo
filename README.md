<p align="center"><a href="https://alshadnjr.github.io/agent-undo/"><img src="docs/demo.gif" width="100%" alt="The Agent Undo website: dominoes that spell UNDO fall over and stand back up, then 106 rows of a database are deleted and every one of them comes back"></a></p>

<h1 align="center">Agent Undo</h1>

<p align="center"><b>An undo button for AI agents. See what they are about to change, approve it, and take it back.</b></p>

<p align="center">
  <a href="https://github.com/alshadnjr/agent-undo/actions/workflows/ci.yml"><img src="https://github.com/alshadnjr/agent-undo/actions/workflows/ci.yml/badge.svg" alt="CI status"></a>
  <img src="https://img.shields.io/badge/node-22.18%2B-0f2038" alt="Node 22.18 or newer">
  <img src="https://img.shields.io/badge/postgres-15%20to%2019-1d6b5c" alt="Postgres 15 to 19">
  <a href="LICENSE"><img src="https://img.shields.io/badge/licence-MIT-ff6038" alt="MIT licence"></a>
</p>

<p align="center"><a href="https://alshadnjr.github.io/agent-undo/#try"><b>Try the real thing in your browser</b></a></p>

An agent says it is "cleaning up inactive test accounts". You press Approve. It deletes 41 customers, and the 65 orders attached to them go too. The approval box never mentioned the orders.

Agent Undo sits between the agent and your Postgres database or your files. It shows you every row that would change before anything happens, and it can put those rows back afterwards.

## Try it in a minute

You need Node 22.18 or newer. The demo has its own database and a pretend agent, so there is no API key and nothing of yours is touched.

```bash
npx github:alshadnjr/agent-undo demo
```

Open the link it prints. The agent is about to make four mistakes, and it waits for you each time.

<p align="center"><img src="docs/console.webp" width="100%" alt="The console: a delete that looks small, with every customer and order it would remove, and the buttons Approve and Block"></p>

## Use it on your own database

```bash
npx github:alshadnjr/agent-undo start --database postgres://localhost/shop --folder .
```

It prints a link for you and an address for your agent. In Claude Code, that is one command:

```bash
claude mcp add --transport http agent-undo http://127.0.0.1:4280/mcp
```

Any agent that speaks [MCP](https://modelcontextprotocol.io) over HTTP works the same way. Leave out `--database` or `--folder` if you only want one of them.

> [!IMPORTANT]
> Give the agent these tools instead of your database password. Agent Undo can't see a change that goes around it.

| Command                            | What it does                                   |
| ---------------------------------- | ---------------------------------------------- |
| `agent-undo demo`                  | Runs the made-up shop                          |
| `agent-undo start`                 | Looks after a database, a folder, or both      |
| `agent-undo clean --older-than 30` | Permanently deletes history older than 30 days |

| Option                  | What it does                                                                                                   |
| ----------------------- | -------------------------------------------------------------------------------------------------------------- |
| `--auto-approve 5`      | Doesn't ask about changes to 5 rows or files, or fewer. They can still be undone. Dropping a table always asks |
| `--max-rows 10000`      | Refuses changes to more rows than this                                                                         |
| `--port 4280`           | Where the console listens                                                                                      |
| `--history .agent-undo` | Where the history is kept                                                                                      |

## What it can take back

| It can undo                                                                                  | It refuses                                                                                                                                       | It can't help with                                                                           |
| -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------- |
| `INSERT`, `UPDATE`, `DELETE` and `MERGE`, with everything that cascades and triggers set off | `TRUNCATE`, `ALTER`, `setval` and other commands it couldn't undo, and Postgres functions that reach files, other databases or other connections | Emails, payments and anything else outside the database and the folder                       |
| `DROP TABLE`, with the rows, indexes and links to other tables                               | Changes to a table that has no primary key                                                                                                       | An agent that has another way in                                                             |
| Files that an agent writes, moves or deletes                                                 | More than 10,000 rows or 500 files at once                                                                                                       | A database function that reaches outside or resets a sequence, because a preview runs it too |

When it isn't sure, it refuses. A refusal says why, and what to do instead.

## How it works

**Preview.** It runs the statement in a transaction, writes down every row that changed, and rolls back. That is why the preview includes cascades and triggers: Postgres really did them. It does this twice, to find values such as `now()` that differ every time. The second time it also undoes the change before rolling back, so you are never asked to approve something that Postgres wouldn't take back.

**Approve.** It runs the statement again and compares the result with what you saw. If the data has moved on and the change would now do something else, nothing is saved and you get a new preview. Values that differ every time, such as `now()`, are named in the preview, and the console shows the real ones afterwards.

**Undo.** It checks that nobody has edited those rows since. Then it puts the old values back and checks its own work, all in one transaction. If someone has edited them, it stops and tells you which rows.

Three checks keep it honest:

- Postgres keeps its own count of the rows it writes. If the record is even one row short, the change is cancelled.
- Every row is rebuilt from its record and compared with the original, byte for byte, before the change can go ahead.
- A note is saved in the same transaction as each change. After a crash or a lost connection, that note settles whether it happened, so nothing runs twice.

It adds one schema, `agent_undo`, and one trigger per table. The trigger does nothing unless Agent Undo is the one making the change, so your app carries on as before.

## Good to know

- **Who can approve:** only someone with the link from the terminal. Agents get no tool for it, and the console listens on your computer only. Any program on your computer can use the agent's address, so it can ask and read, but not approve.
- **Your data stays with you.** Nothing is sent anywhere. Old rows are kept in your database, and old files in `.agent-undo`. Both can hold customer data, so run `clean` now and then.
- **`.env` files stay hidden** from the agent, because they often hold the database password.
- **The database role** you give it needs to own the tables, because it adds triggers. Use one that can only reach what the agent should, and not a superuser. An agent can read everything that role can read.
- **Ids can skip.** A preview uses up a few numbers from a sequence, just as any rolled back insert does in Postgres.
- **A dropped table keeps its links** while it waits to be cleaned up. Until then, Postgres can refuse to delete rows that it points to.
- **It is new.** Try it on a copy first, and keep your backups. This is a seatbelt, not a locked door.

To remove it, run `drop schema agent_undo cascade`. That takes the triggers and the history with it. Tables you dropped wait in `agent_undo_trash` until you clean them up.

## Use it in your own code

```ts
import { AgentUndo, folderStore, postgres } from 'agent-undo'

const undo = await AgentUndo.open({
  database: postgres('postgres://localhost/shop'),
  store: await folderStore('.agent-undo'),
})

const outcome = await undo.propose({ kind: 'sql', sql: "delete from customers where plan = 'free'" })
if (outcome.status === 'pending') {
  const { id, preview } = outcome.action
  console.log(preview) // every row, before anything happens
  await undo.approve(id)
  await undo.undo(id)
}
```

## What's in here

```text
src/core/     the engine: preview, approve, undo. Runs in Node and in a browser
src/node/     the command, the console's server, the MCP tools, files on disk
web/          the website and the console (React, Three.js, GSAP, Motion)
test/         tests for the engine, files, server, and both pages in real browsers
```

CI runs every push on Linux, macOS and Windows, on Postgres 15 to 19, and in Chrome, Safari's engine and Firefox. [CONTRIBUTING.md](CONTRIBUTING.md) shows how to run the same checks.

## Licence

[MIT](LICENSE). Made by [Alshadh](https://alshadh-portfolio.vercel.app).
