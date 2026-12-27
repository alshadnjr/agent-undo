# Contributing

You need Node 22.18 or newer.

```bash
git clone https://github.com/alshadnjr/agent-undo
cd agent-undo
npm install
npm test
```

The tests use PGlite, which is Postgres running inside Node, so there is no database to set up. To run them on a real server, point them at an **empty** database. They delete everything in its `public` schema.

```bash
TEST_DATABASE_URL=postgres://postgres@localhost/scratch node --test test/postgres.test.ts
```

| Command                                | What it does                                                    |
| -------------------------------------- | --------------------------------------------------------------- |
| `npm run check`                        | Types, style and formatting                                     |
| `npm test`                             | The engine, files and server                                    |
| `npm run dev`                          | The website, reloading as you edit                              |
| `npm run build`                        | The package and its console                                     |
| `npm run record`                       | Saves a real run for the website to replay                      |
| `npm run site && npm run test:browser` | Both pages in real browsers. Run `npx playwright install` first |

## The one rule

**If it can't be undone exactly, it must be refused.** A change that is turned down is a small annoyance. A change that can't be taken back is what this project exists to prevent.

So a new kind of change needs a test that compares the whole database, or the whole folder, before the change and after the undo. `test/postgres.test.ts` has many to copy.

## Found a change it gets wrong?

Please [open an issue](https://github.com/alshadnjr/agent-undo/issues) with the table, the statement, and what you expected. That is the most useful thing you can send.
