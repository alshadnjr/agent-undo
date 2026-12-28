import assert from 'node:assert/strict'
import { after, before, beforeEach, describe, test } from 'node:test'
import type { Action, Database, Preview } from '../src/core/index.ts'
import { AgentUndo, memoryStore, UndoError } from '../src/core/index.ts'
import type { TestDatabase } from './databases.ts'
import { testDatabase } from './databases.ts'

const SHOP = `
  drop schema if exists agent_undo cascade;
  drop schema if exists agent_undo_trash cascade;
  drop schema public cascade;
  create schema public;
  create table customers (
    id int primary key generated always as identity,
    email text not null unique,
    plan text not null default 'free',
    balance numeric(12, 2) not null default 0,
    updated_at timestamptz not null default '2026-01-01'
  );
  create table orders (
    id bigint primary key,
    customer_id int not null references customers on delete cascade,
    total numeric not null
  );
  create table notes (
    id int primary key,
    customer_id int references customers on delete set null,
    body text
  );
  create table log (line text);
  insert into customers (email, plan, balance) values
    ('ada@example.com', 'pro', 10.50), ('bob@example.com', 'free', 0), ('cy@example.com', 'free', 3.00);
  insert into orders values (9007199254740993, 1, 20.10), (2, 2, 5), (3, 2, 7.00);
  insert into notes values (1, 2, 'called twice'), (2, 1, null);
`

let db: TestDatabase
let undo: AgentUndo

before(async () => {
  db = await testDatabase()
})
after(async () => {
  await undo?.close()
  await db.end()
})
beforeEach(async () => {
  await undo?.close()
  await db.exec(SHOP)
  undo = await AgentUndo.open({ database: db.reopen(), store: memoryStore() })
})

async function propose(sql: string): Promise<Action> {
  const outcome = await undo.propose({ kind: 'sql', sql })
  assert.ok('action' in outcome, 'expected a change, not a read')
  return outcome.action
}
async function run(sql: string): Promise<Action> {
  const action = await propose(sql)
  assert.equal(action.status, 'pending', action.problem?.message)
  await undo.approve(action.id)
  assert.equal(action.status, 'applied', action.problem?.message)
  return action
}
const rows = (preview?: Preview) => {
  assert.equal(preview?.kind, 'rows')
  return (preview as Extract<Preview, { kind: 'rows' }>).tables
}
const everything = async () =>
  Object.fromEntries(await Promise.all(['customers', 'orders', 'notes'].map(async (t) => [t, await db.dump(t)])))

/** Runs a statement, undoes it, redoes it, and undoes it again, checking the data each time. */
async function roundTrip(sql: string): Promise<Action> {
  const start = await everything()
  const action = await run(sql)
  const changed = await everything()
  assert.notDeepEqual(changed, start)
  await undo.undo(action.id)
  assert.deepEqual(await everything(), start)
  await undo.redo(action.id)
  assert.deepEqual(await everything(), changed)
  await undo.undo(action.id)
  assert.deepEqual(await everything(), start)
  return action
}

describe('reading', () => {
  test('goes straight through and leaves no action behind', async () => {
    const outcome = await undo.propose({ kind: 'sql', sql: 'select id, email from customers order by id limit 1' })
    assert.deepEqual(outcome, {
      status: 'read',
      result: { names: ['id', 'email'], rows: [{ id: '1', email: 'ada@example.com' }], more: false },
    })
    assert.equal(undo.list().length, 0)
  })

  test('spots a write hidden in a WITH or in a function', async () => {
    await db.exec(`create function sneaky() returns int language sql as 'delete from notes returning id'`)
    const hidden = await propose('with gone as (delete from notes returning *) select count(*) from gone')
    assert.equal(rows(hidden.preview)[0]?.deleted, 2)
    assert.equal(rows((await propose('select sneaky()')).preview)[0]?.deleted, 2)
  })

  test('hands back only the first rows of a huge result', async () => {
    const outcome = await undo.propose({ kind: 'sql', sql: 'select i from generate_series(1, 100000000) i' })
    assert.ok('result' in outcome)
    assert.deepEqual([outcome.result?.rows.length, outcome.result?.more], [500, true])
  })

  test('treats a change that matches nothing as a read', async () => {
    const outcome = await undo.propose({ kind: 'sql', sql: 'delete from notes where id = 404 returning id' })
    assert.deepEqual(outcome, { status: 'read', result: { names: ['id'], rows: [], more: false } })
    const locked = await undo.propose({ kind: 'sql', sql: 'select id from notes order by id for update' })
    assert.equal('result' in locked && locked.result?.rows.length, 2)
    assert.equal(undo.list().length, 0)
  })

  test('passes on the error for a mistake, without bothering anyone', async () => {
    await assert.rejects(
      undo.propose({ kind: 'sql', sql: 'select * from nowhere' }),
      /relation "nowhere" does not exist/,
    )
    await assert.rejects(undo.propose({ kind: 'sql', sql: 'delete from nowhere' }), /relation "nowhere" does not exist/)
    await assert.rejects(undo.propose({ kind: 'sql', sql: '  -- nothing here' }), /no SQL statement/)
    assert.equal(undo.list().length, 0)
  })
})

describe('previewing', () => {
  test('shows every row, including the ones a cascade takes along, and changes nothing', async () => {
    const start = await everything()
    const action = await propose("delete from customers where plan = 'free'")
    const tables = Object.fromEntries(rows(action.preview).map((t) => [t.table, t]))
    assert.equal(tables.customers?.deleted, 2)
    assert.equal(tables.orders?.deleted, 2)
    assert.equal(tables.notes?.updated, 1)
    assert.equal(action.size, 5)
    assert.equal(tables.customers?.rows[0]?.before?.email, 'bob@example.com')
    assert.deepEqual(tables.customers?.key, ['id'])
    assert.deepEqual(await everything(), start)
  })

  test('keeps numbers exact', async () => {
    const action = await propose('update orders set total = total + 0.10 where id = 9007199254740993')
    const change = rows(action.preview)[0]?.rows[0]
    assert.deepEqual(
      [change?.before?.id, change?.before?.total, change?.after?.total],
      ['9007199254740993', '20.10', '20.20'],
    )
  })

  test('names the columns that differ on every run, and still approves them', async () => {
    const action = await propose("update customers set updated_at = clock_timestamp(), plan = 'pro' where id = 2")
    assert.deepEqual(rows(action.preview)[0]?.varies, ['updated_at'])
    await undo.approve(action.id)
    assert.equal(action.status, 'applied')
  })

  test('refuses a statement that picks different rows each time', async () => {
    await db.exec(`insert into orders select i, 1, 1 from generate_series(10, 200) i`)
    const action = await propose('delete from orders where random() < 0.5')
    assert.equal(action.status, 'refused')
    assert.match(action.problem!.message, /different rows each time/)
  })
})

describe('approving', () => {
  test('returns the rows of a RETURNING clause', async () => {
    const action = await propose("update customers set plan = 'team' where id = 1 returning id, plan")
    const outcome = await undo.approve(action.id)
    assert.deepEqual('result' in outcome && outcome.result?.rows, [{ id: '1', plan: 'team' }])
  })

  test('stops if the data changed after the preview, and shows the new preview', async () => {
    const action = await propose("delete from customers where plan = 'free'")
    await db.exec("update customers set plan = 'free' where id = 1")
    await undo.approve(action.id)
    assert.equal(action.status, 'pending')
    assert.equal(action.problem?.code, 'changed-since-preview')
    assert.equal(rows(action.preview).find((t) => t.table === 'customers')?.deleted, 3)
    assert.equal((await db.dump('customers')).length, 3)
    await undo.approve(action.id)
    assert.equal(action.status, 'applied')
    assert.equal((await db.dump('customers')).length, 0)
  })

  test('stops if only the resulting values would differ', async () => {
    await db.exec('create table rate (id int primary key, value numeric); insert into rate values (1, 2)')
    const action = await propose('update orders set total = total * (select value from rate) where id = 2')
    await db.exec('update rate set value = 100')
    await undo.approve(action.id)
    assert.equal(action.problem?.code, 'changed-since-preview')
    assert.ok((await db.dump('orders')).includes('(2,2,5)'))
  })

  test('works for new rows whose ids come from a sequence', async () => {
    await roundTrip("insert into customers (email) values ('dee@example.com'), ('eve@example.com')")
  })

  test('goes ahead by itself under the limit, and asks above it', async () => {
    await undo.close()
    undo = await AgentUndo.open({ database: db.reopen(), store: memoryStore(), autoApprove: 1 })
    const small = await propose("update customers set plan = 'pro' where id = 2")
    assert.deepEqual([small.status, small.automatic], ['applied', true])
    assert.equal((await propose("update customers set plan = 'x'")).status, 'pending')
  })

  test('always asks before it drops a table, whatever the limit', async () => {
    await undo.close()
    undo = await AgentUndo.open({ database: db.reopen(), store: memoryStore(), autoApprove: 100 })
    assert.equal((await propose('drop table notes')).status, 'pending')
  })

  test('shows what really happened once it has run', async () => {
    const action = await propose('update customers set email = gen_random_uuid()::text where id = 1')
    assert.deepEqual(rows(action.preview)[0]!.varies, ['email'])
    await undo.approve(action.id)
    const [{ rows: shown, varies }] = rows(action.preview) as [ReturnType<typeof rows>[number]]
    assert.deepEqual(varies, [])
    assert.ok((await db.dump('customers')).join().includes(shown[0]!.after!.email!))
  })

  test('can only be decided once', async () => {
    const action = await propose('delete from notes')
    const results = await Promise.allSettled([undo.approve(action.id), undo.approve(action.id), undo.block(action.id)])
    assert.deepEqual(
      results.map((r) => r.status),
      ['fulfilled', 'rejected', 'rejected'],
    )
  })
})

describe('undoing', () => {
  test('a delete with cascades', async () => {
    await roundTrip("delete from customers where plan = 'free'")
  })
  test('an update', async () => {
    await roundTrip('update customers set balance = balance * 2, plan = upper(plan)')
  })
  test('an upsert that adds one row and changes another', async () => {
    await roundTrip(`insert into orders values (2, 1, 99), (77, 3, 1)
      on conflict (id) do update set total = excluded.total, customer_id = excluded.customer_id`)
  })
  test('a merge', async () => {
    await roundTrip(`merge into orders o using (values (2, 0), (3, 8), (50, 1)) v (id, total) on o.id = v.id
      when matched and v.total = 0 then delete
      when matched then update set total = v.total
      when not matched then insert values (v.id, 1, v.total)`)
  })
  test('a changed primary key', async () => {
    await roundTrip('update orders set id = id + 1000 where id < 10')
  })
  test('ids that move along by one, so that old and new rows overlap', async () => {
    await db.exec('alter table orders drop constraint orders_pkey, add primary key (id) deferrable initially deferred')
    await db.exec('insert into orders values (4, 1, 1)')
    await roundTrip('update orders set id = id + 1 where id < 10')
  })
  test('rows whose new key clashes on another unique column', async () => {
    await db.exec("create table tags (id int primary key, name text unique); insert into tags values (1, 'a')")
    const action = await run('update tags set id = 2')
    await undo.undo(action.id)
    assert.deepEqual(await db.dump('tags'), ['(1,a)'])
  })
  test('unique values that move along by one', async () => {
    await db.exec(`create table queue (id int primary key, place int not null unique);
      insert into queue values (1, 1), (2, 2), (3, 3)`)
    const start = await db.dump('queue')
    const action = await run('update queue set place = place - 1')
    await undo.undo(action.id)
    assert.deepEqual(await db.dump('queue'), start)
    await undo.redo(action.id)
    await undo.undo(action.id)
    assert.deepEqual(await db.dump('queue'), start)
  })
  test('a unique value that a deleted row passes on to another', async () => {
    await db.exec(`create table queue (id int primary key, place int not null unique);
      insert into queue values (1, 1), (2, 2), (3, 3);
      create function close_up() returns trigger language plpgsql as
        $$ begin update queue set place = place - 1 where place > old.place; return null; end $$;
      create trigger close_up after delete on queue for each row execute function close_up()`)
    const start = await db.dump('queue')
    const action = await run('delete from queue where id = 1')
    assert.deepEqual(await db.dump('queue'), ['(2,1)', '(3,2)'])
    await undo.undo(action.id)
    assert.deepEqual(await db.dump('queue'), start)
  })
  test('a table that refers to itself', async () => {
    await db.exec(`create table staff (id int primary key, boss int references staff on delete cascade);
      insert into staff values (3, null), (1, 3), (2, 1)`)
    const action = await run('delete from staff where id = 3')
    assert.equal(action.size, 3)
    await undo.undo(action.id)
    assert.deepEqual(await db.dump('staff'), ['(1,3)', '(2,1)', '(3,)'])
  })

  test('every kind of value comes back exactly', async () => {
    await db.exec(`
      create type mood as enum ('ok', 'not "ok"');
      create domain percent as int check (value between 0 and 100);
      create type pair as (a int, b text);
      create table odd (
        "Id %I" text, second int, j json, jb jsonb, n numeric, f float8, r real, b bytea, t timestamptz, d date, ts timestamp,
        iv interval, a text[], aa int[][], m mood, p percent, c pair, cs pair[], rg int4range, u uuid, ip inet, bits varbit,
        twice int generated always as (second * 2) stored, ch char(5), mon time with time zone, x xml,
        primary key (second, "Id %I"));
      insert into odd values (
        E'it''s "q" \\\\ \\n', 1, '{"b": 1,   "a":2, "a":3}', '{"b":1}', 1.10000, 'NaN', 0.1, '\\x00ff', '2026-03-29 01:30:00.123456+05:30',
        'infinity', '-infinity', '1 mon -3 days 04:05:06.7', array['a,b', null, '', 'NULL', '{x}'], '{{1,2},{3,4}}', 'not "ok"', 7,
        row(1, 'x,"y"'), array[row(null, '')::pair], '[1,5)', 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11', '10.0.0.1/8', B'1011',
        default, 'ab', '12:00+02', '<a>1</a>');
      insert into odd (second, "Id %I", n, f) values (2, '', 'NaN', '-Infinity')`)
    const start = await db.dump('odd')
    const gone = await run('delete from odd')
    await undo.undo(gone.id)
    assert.deepEqual(await db.dump('odd'), start)
    const changed = await run('update odd set n = 5, j = null, a = null, rg = null, c = null, t = now(), iv = null')
    await undo.undo(changed.id)
    assert.deepEqual(await db.dump('odd'), start)
  })

  test('is quiet about triggers that would react to it, and switches them back on', async () => {
    await db.exec(`
      create function stamp() returns trigger language plpgsql as $$ begin new.updated_at := now(); return new; end $$;
      create trigger stamp before update on customers for each row execute function stamp();
      create trigger off before update on customers for each row execute function stamp();
      alter table customers disable trigger off`)
    await roundTrip("update customers set plan = 'team'")
    const modes = await undo.propose({
      kind: 'sql',
      sql: "select tgname, tgenabled from pg_trigger where tgname in ('stamp', 'off') order by 1",
    })
    assert.deepEqual('result' in modes && modes.result?.rows.map((r) => r.tgenabled), ['D', 'O'])
  })

  test('covers changes that triggers make, even to a row the statement also changes', async () => {
    await db.exec(`
      create function tally() returns trigger language plpgsql as $$ begin
        if pg_trigger_depth() = 1 then update customers set balance = balance + 1; end if; return null; end $$;
      create trigger tally after update on customers for each row execute function tally()`)
    await roundTrip("update customers set plan = 'team'")
  })

  test('covers partitioned tables, including rows that move between partitions', async () => {
    await db.exec(`create table events (id int, day date, primary key (id, day)) partition by range (day);
      create table events_1 partition of events for values from ('2026-01-01') to ('2026-02-01');
      create table events_2 partition of events for values from ('2026-02-01') to ('2026-03-01');
      insert into events values (1, '2026-01-05'), (2, '2026-01-06')`)
    const start = await db.dump('events')
    const action = await run("update events set day = '2026-02-02' where id = 1")
    await undo.undo(action.id)
    assert.deepEqual(await db.dump('events'), start)
  })

  test('picks up a table that was created later, and a primary key that changed', async () => {
    await db.exec('create table late (a int primary key, b int not null); insert into late values (1, 1)')
    let action = await run('delete from late')
    await undo.undo(action.id)
    await db.exec('alter table late drop constraint late_pkey, add primary key (b, a)')
    action = await run('update late set a = 5')
    assert.deepEqual(rows(action.preview)[0]?.key, ['b', 'a'])
    await undo.undo(action.id)
    assert.deepEqual(await db.dump('late'), ['(1,1)'])
  })
})

describe('undoing when the data has moved on', () => {
  const conflict = (pattern: RegExp) => (error: unknown) => {
    assert.ok(error instanceof UndoError)
    assert.equal(error.problem.code, 'changed-since', error.message)
    assert.match([error.message, ...(error.problem.items ?? [])].join(' | '), pattern)
    return true
  }

  test('never overwrites a newer change', async () => {
    const action = await run("update customers set plan = 'team'")
    await db.exec("update customers set plan = 'gold' where id = 2")
    const now = await everything()
    await assert.rejects(undo.undo(action.id), conflict(/1 row has changed since.*customers 2 was changed/))
    assert.deepEqual(await everything(), now)
    assert.equal(action.status, 'applied')
    await db.exec("update customers set plan = 'team' where id = 2")
    await undo.undo(action.id)
    assert.equal(action.status, 'undone')
    assert.equal(action.problem, undefined)
  })

  test('notices a row that was added again or deleted', async () => {
    const gone = await run('delete from notes where id = 1')
    await db.exec("insert into notes values (1, null, 'new')")
    await assert.rejects(undo.undo(gone.id), conflict(/notes 1 was added again/))
    const added = await run("insert into notes values (5, null, 'x')")
    await db.exec('delete from notes where id = 5')
    await assert.rejects(undo.undo(added.id), conflict(/notes 5 was deleted/))
  })

  test('never deletes newer rows that depend on the ones being undone', async () => {
    const action = await run("insert into customers (email) values ('dee@example.com')")
    await db.exec("insert into orders select 500, id, 1 from customers where email = 'dee@example.com'")
    await assert.rejects(undo.undo(action.id), conflict(/newer data now depends on them/))
    assert.equal((await db.dump('orders')).length, 4)
  })

  test('explains a table whose columns changed, or that is gone', async () => {
    const action = await run('delete from notes')
    await db.exec('alter table notes add column extra int')
    await assert.rejects(undo.undo(action.id), conflict(/columns of notes have changed/))
    await db.exec('drop table notes')
    await assert.rejects(undo.undo(action.id), conflict(/notes no longer exists/))
  })

  test('undoes a run of actions, newest first', async () => {
    const start = await everything()
    const first = await run("update customers set plan = 'a'")
    await run("update customers set plan = 'b'")
    await run('delete from customers')
    await assert.rejects(undo.undo(first.id), conflict(/3 rows have changed since/))
    assert.equal((await undo.undoBackTo(first.id)).length, 3)
    assert.deepEqual(await everything(), start)
  })
})

describe('dropping tables', () => {
  test('brings back the table with its rows, indexes, defaults and links', async () => {
    await db.exec("create index on notes (body); alter table notes alter body set default 'hi'")
    const start = await db.dump('notes')
    const action = await propose('DROP TABLE notes;')
    assert.equal(action.preview?.kind, 'drop')
    assert.deepEqual(
      action.preview.tables.map((t) => [t.table, t.rowCount, t.rows.length]),
      [['notes', 2, 2]],
    )
    await undo.approve(action.id)
    await assert.rejects(db.dump('notes'), /does not exist/)
    await undo.undo(action.id)
    assert.deepEqual(await db.dump('notes'), start)
    await assert.rejects(db.exec('insert into notes values (9, 999)'), /foreign key/)
    await db.exec('insert into notes (id) values (9)')
    assert.ok((await db.dump('notes')).includes('(9,,hi)'))
    await undo.redo(action.id)
    await assert.rejects(db.dump('notes'), /does not exist/)
    await undo.undo(action.id)
    assert.equal((await db.dump('notes')).length, 3)
  })

  test('leaves a new table with the same name alone', async () => {
    const action = await run('drop table if exists notes, log')
    await db.exec('create table log (fresh int)')
    await assert.rejects(undo.undo(action.id), /A new table called log exists now/)
    await assert.rejects(db.dump('notes'), /does not exist/)
    await db.exec('drop table log')
    await undo.undo(action.id)
    assert.equal((await db.dump('notes')).length, 2)
  })

  test('refuses what it could not put back', async () => {
    assert.match((await propose('drop table customers cascade')).problem!.message, /without CASCADE/)
    await assert.rejects(propose('drop table customers'), /other objects depend on it/)
  })
})

describe('refusing', () => {
  const refused = async (sql: string, reason: RegExp) => {
    const start = await everything()
    const action = await propose(sql)
    assert.equal(action.status, 'refused', sql)
    assert.match(action.problem!.message, reason)
    assert.deepEqual(await everything(), start)
  }

  test('statements that cannot be undone, with a better idea where there is one', async () => {
    await refused('truncate notes', /Use DELETE without a WHERE/)
    await refused('alter table notes add x int', /can't undo ALTER/)
    await refused('/* hi /* nested */ */ -- x\n vacuum', /can't undo VACUUM/)
    await refused('do $$ begin delete from notes; end $$', /can't undo DO/)
    await refused('commit', /no transaction to commit/)
    await refused("copy notes to program 'true'", /can't undo COPY/)
  })

  test('a table with no primary key', async () => {
    assert.deepEqual(undo.untracked, ['log'])
    await refused("insert into log values ('x')", /change log.*no primary key/)
  })

  test('a change to the structure that a function tries to slip in', async () => {
    await db.exec(
      `create function sly() returns int language plpgsql as $$ begin create table t (i int); return 1; end $$`,
    )
    await refused('select sly()', /changes the structure/)
  })

  test('attempts to switch the recording off, or to edit it', async () => {
    await refused(
      "with off as materialized (select set_config('agent_undo.run', '', true)) delete from notes using off where id > 0",
      /own records/,
    )
    await refused("select set_config('track_counts', 'off', true)", /set_config, because it could switch off/)
    await refused("update pg_settings set setting = 'off' where name = 'track_counts'", /pg_settings/)
    const action = await run('delete from notes where id = 1')
    await refused('delete from agent_undo.change', /own records/)
    await refused("update agent_undo.run set id = 'x'", /own records/)
    await undo.undo(action.id)
  })

  test('a made-up record that hides what really changed', async () => {
    await refused(
      `insert into agent_undo.change (run, relation, table_schema, table_name)
       select current_setting('agent_undo.run'), 'log'::regclass, 'public', 'log'`,
      /own records/,
    )
    // A temporary table with the name of Postgres's own counter must not be mistaken for it.
    await refused(
      `with one as (select 1) select 1::oid relid, 'public'::name schemaname, 'x'::name relname,
         0 n_tup_ins, 0 n_tup_upd, 0 n_tup_del into temp pg_stat_xact_all_tables from one`,
      // Postgres lists the tables in any order, so either check can be the one that stops it.
      /changes the structure|would change pg_temp/,
    )
  })

  test('functions that reach further than a rollback', async () => {
    await refused('select U&"set\\0076al"(\'customers_id_seq\', 99)', /Write the name out/)
    await refused("select query_to_xml('select set' || 'val(1)', true, true, '')", /query_to_xml, because/)
    await refused("select pg_catalog.pg_read_file('/etc/passwd')", /pg_read_file, because it reaches files/)
    await refused("select dblink_exec('', 'delete from notes')", /dblink_exec, because/)
    await refused('select pg_terminate_backend(1)', /more than the rows/)
  })

  test('rows that Postgres would not take back, before anyone can approve it', async () => {
    await db.exec(`create table hens (id int primary key, egg int);
      create table eggs (id int primary key, hen int not null references hens on delete cascade);
      alter table hens add foreign key (egg) references eggs on delete cascade;
      insert into hens values (1, null); insert into eggs values (1, 1); update hens set egg = 1`)
    await refused('delete from hens', /could not put the rows back.*foreign key/)
    assert.deepEqual([await db.dump('hens'), await db.dump('eggs')], [['(1,1)'], ['(1,1)']])
  })

  test('two statements in one', async () => {
    await assert.rejects(propose('select 1; delete from notes'), /multiple commands/)
    await assert.rejects(propose('delete from notes; commit'), /multiple commands/)
    assert.equal((await db.dump('notes')).length, 2)
  })

  test('more rows than the limit', async () => {
    await undo.close()
    undo = await AgentUndo.open({ database: db.reopen(), store: memoryStore(), maxRows: 2 })
    await refused('delete from orders', /3 rows. The limit is 2/)
  })
})

test('refuses to move a sequence, which no rollback could put back', async () => {
  for (const name of ['setval', 'pg_catalog."setval"', 'setval/**/']) {
    const action = await propose(`select ${name}('customers_id_seq', 1, false)`)
    assert.equal(action.status, 'refused')
  }
  await db.exec("insert into customers (email) values ('dee@example.com')")
  assert.match((await db.dump('customers')).join(), /\(4,dee/)
})

describe('surviving a crash', () => {
  for (const when of ['before', 'after'] as const) {
    test(`that comes just ${when} the change is committed`, async () => {
      const store = memoryStore()
      await undo.close()
      undo = await AgentUndo.open({ database: db.reopen(), store })
      const start = await everything()
      const action = await propose('delete from notes')
      // Keep what is on disk from the moment before the change starts.
      const { save } = store
      let crashed = false
      store.save = async (saved) => {
        if (crashed) throw new Error('power cut')
        await save(saved)
        if (saved.action.running) crashed = true
      }
      if (when === 'after') await assert.rejects(undo.approve(action.id), /power cut/)
      else await save({ action: { ...action, runs: 1, running: { id: `${action.id}-1`, doing: 'apply' } } })
      store.save = save
      await undo.close()
      undo = await AgentUndo.open({ database: db.reopen(), store })
      const found = undo.get(action.id)
      assert.equal(found.status, when === 'after' ? 'applied' : 'pending')
      assert.equal(found.running, undefined)
      if (when === 'before') await undo.approve(action.id)
      assert.equal((await db.dump('notes')).length, 0)
      await undo.undo(action.id)
      assert.deepEqual(await everything(), start)
    })
  }

  for (const cut of ['answer', 'connection'] as const) {
    test(`never runs a change twice when the ${cut} is lost during a commit`, async () => {
      const real = db.reopen()
      let armed = false
      let down = false
      const flaky: Database = {
        close: () => real.close(),
        connect: (work) => {
          if (down) return Promise.reject(new Error('connection refused'))
          return real.connect((connection) =>
            work({
              async query(sql, params) {
                const result = await connection.query(sql, params)
                if (sql === 'COMMIT' && armed) {
                  armed = false
                  down = cut === 'connection'
                  throw new Error('connection reset')
                }
                return result
              },
            }),
          )
        },
      }
      await undo.close()
      undo = await AgentUndo.open({ database: flaky, store: memoryStore() })
      const start = await everything()
      const action = await propose('update customers set balance = balance + 1')

      armed = true
      if (cut === 'answer') await undo.approve(action.id)
      else {
        await assert.rejects(undo.approve(action.id), /not known yet/)
        await assert.rejects(undo.approve(action.id), /connection refused/)
        down = false
        await assert.rejects(undo.approve(action.id), /Nothing ran twice/)
      }
      assert.equal(undo.get(action.id).status, 'applied')
      assert.match((await db.dump('customers')).join(), /11\.50/)

      armed = true
      if (cut === 'answer') await undo.undo(action.id)
      else {
        await assert.rejects(undo.undo(action.id), /not known yet/)
        down = false
        await assert.rejects(undo.undo(action.id), /Nothing ran twice/)
      }
      assert.equal(undo.get(action.id).status, 'undone')
      assert.deepEqual(await everything(), start)
    })
  }

  test('forgets old actions and empties the trash', async () => {
    const dropped = await run('drop table notes')
    const kept = await propose('delete from orders')
    assert.equal(await undo.forgetBefore(new Date(Date.now() + 1000)), 1)
    assert.deepEqual(
      undo.list().map((a) => a.id),
      [kept.id],
    )
    assert.throws(() => undo.get(dropped.id))
    const left = await db.dump(
      "(select 1 from pg_class c where c.relnamespace = 'agent_undo_trash'::regnamespace and c.relkind = 'r')",
    )
    assert.deepEqual(left, [])
  })
})
