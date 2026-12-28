/**
 * Everything Agent Undo adds to a database. It lives in its own schema, plus one
 * trigger per table that does nothing unless Agent Undo itself is making a change.
 */
export const install = [
  'create schema if not exists agent_undo',

  // One row per change that was committed. It is written in the same transaction as
  // the change, so after a crash it says for certain whether the change happened.
  `create table if not exists agent_undo.run (
    id text primary key,
    at timestamptz not null default now(),
    dropped json
  )`,

  `create table if not exists agent_undo.change (
    id bigint generated always as identity primary key,
    run text not null,
    relation oid not null,
    table_schema text not null,
    table_name text not null,
    key_before text,
    key_after text,
    before json,
    after json
  )`,
  'create index if not exists change_run on agent_undo.change (run, id)',

  // Rows are kept as JSON because it survives being read back by people and by code.
  // Not every value survives the trip, so each row is rebuilt and compared byte for
  // byte before the change is allowed to go ahead.
  `create or replace function agent_undo.capture() returns trigger
  language plpgsql security definer
  set search_path = pg_catalog, pg_temp
  set timezone = 'UTC' set datestyle = 'ISO, YMD' set intervalstyle = 'postgres'
  set bytea_output = 'hex' set extra_float_digits = 1
  as $$
  declare
    old_row json;
    new_row json;
    old_key text;
    new_key text;
    exact boolean;
  begin
    if tg_op <> 'INSERT' then
      old_row := to_json(old);
      execute format('select json_populate_record(null::%I.%I, $1) *= $2', tg_table_schema, tg_table_name)
        into exact using old_row, old;
      if not exact then
        raise exception using errcode = 'AU001',
          message = format('%I.%I', tg_table_schema, tg_table_name);
      end if;
      select json_agg(old_row ->> name order by i)::text into old_key
        from unnest(tg_argv) with ordinality as k(name, i);
    end if;
    if tg_op <> 'DELETE' then
      new_row := to_json(new);
      select json_agg(new_row ->> name order by i)::text into new_key
        from unnest(tg_argv) with ordinality as k(name, i);
    end if;
    insert into agent_undo.change (run, relation, table_schema, table_name, key_before, key_after, before, after)
      values (current_setting('agent_undo.run'), tg_relid, tg_table_schema, tg_table_name,
              old_key, new_key, old_row, new_row);
    return null;
  end
  $$`,
]

/** Sorts before every other trigger name, so a row is recorded before other triggers react to it. */
export const TRIGGER = '!agent_undo'

/** Ordinary tables with a primary key, and the trigger arguments each one has now. */
export const trackable = `
  select n.nspname as schema, c.relname as name,
    (select json_agg(a.attname order by k.i)
       from pg_catalog.pg_index x
       cross join lateral unnest(x.indkey::int2[]) with ordinality as k(attnum, i)
       join pg_catalog.pg_attribute a on a.attrelid = c.oid and a.attnum = k.attnum
      where x.indrelid = c.oid and x.indisprimary)::text as key,
    encode(t.tgargs, 'hex') as args
  from pg_catalog.pg_class c
  join pg_catalog.pg_namespace n on n.oid = c.relnamespace
  left join pg_catalog.pg_trigger t on t.tgrelid = c.oid and t.tgname = '${TRIGGER}'
  where c.relkind in ('r', 'p') and not c.relispartition and c.relpersistence <> 't'
    and n.nspname not in ('pg_catalog', 'information_schema', 'agent_undo', 'agent_undo_trash')
    and n.nspname not like 'pg\\_%'
    and exists (select 1 from pg_catalog.pg_index x where x.indrelid = c.oid and x.indisprimary)`

/** How many rows this transaction has written in each table, counted by Postgres itself. */
export const written = `
  select relid::text as relation, schemaname as schema, relname as name,
    (n_tup_ins + n_tup_upd + n_tup_del)::text as total,
    (n_tup_upd + n_tup_del)::text as rewritten
  from pg_catalog.pg_stat_xact_all_tables
  where n_tup_ins + n_tup_upd + n_tup_del > 0 and schemaname <> 'pg_toast'`
