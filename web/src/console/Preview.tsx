import { useState } from 'react'
import type { FileChange, Row, RowChange, Preview as Shown, TableChange } from '../../../src/core/types.ts'
import { lines } from './diff.ts'
import { count, plain } from './words.ts'

const FIRST = 8

export function Preview({ preview }: { preview: Shown }) {
  if (preview.kind === 'files') return preview.files.map((file) => <FileView key={file.path} file={file} />)
  if (preview.kind === 'drop') {
    return preview.tables.map(({ table, rowCount, rows }) => (
      <section key={table} className="change">
        <h3>
          {plain(table)} <span>the whole table goes, with {count(rowCount, 'row')}</span>
        </h3>
        <Grid
          label={`Rows in ${table}`}
          columns={Object.keys(rows[0] ?? {})}
          rows={rows.map((before) => ({ op: 'delete', before }))}
        />
      </section>
    ))
  }
  return preview.tables.map((table) => <TableView key={table.table} table={table} />)
}

function TableView({ table }: { table: TableChange }) {
  const [all, setAll] = useState(false)
  const { inserted, updated, deleted, rows, more, varies } = table
  const said = [
    deleted && `${deleted.toLocaleString('en')} deleted`,
    updated && `${updated.toLocaleString('en')} changed`,
    inserted && `${inserted.toLocaleString('en')} added`,
  ].filter(Boolean)
  const sample = rows[0]?.after ?? rows[0]?.before ?? {}
  // Changed columns come right after the key, so that they are in view on a phone.
  const changed = new Set(
    rows.flatMap(({ before, after }) => Object.keys(after ?? {}).filter((c) => before && before[c] !== after![c])),
  )
  const rank = (column: string) => (table.key.includes(column) ? 0 : changed.has(column) ? 1 : 2)
  const columns = Object.keys(sample).sort((a, b) => rank(a) - rank(b))
  const left = rows.length - FIRST

  return (
    <section className="change">
      <h3>
        {plain(table.table)} <span>{said.join(', ')}</span>
      </h3>
      <Grid label={`Changes in ${table.table}`} columns={columns} rows={all ? rows : rows.slice(0, FIRST)} />
      {left > 0 && !all && (
        <button type="button" className="more" onClick={() => setAll(true)}>
          Show {left} more
        </button>
      )}
      {more > 0 && (all || left <= 0) && <p className="aside">And {count(more, 'more row')} not listed here.</p>}
      {varies.length > 0 && (
        <p className="aside">
          {plain(varies.join(', '))} will get a different value when it runs, such as the current time or the next free
          id. The statement says how it is worked out.
        </p>
      )}
    </section>
  )
}

function Grid({ label, columns, rows }: { label: string; columns: string[]; rows: RowChange[] }) {
  return (
    // Focusable so that it can be scrolled from the keyboard.
    <section className="grid" tabIndex={0} aria-label={label} data-lenis-prevent-touch>
      <table>
        <thead>
          <tr>
            {columns.map((column) => (
              <th key={column} scope="col">
                {plain(column)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map(({ op, before, after }, i) => (
            <tr key={i} className={op}>
              {columns.map((column) => (
                <td key={column}>
                  <CellView before={before} after={after} column={column} />
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  )
}

function CellView({ before, after, column }: { before: Row | undefined; after: Row | undefined; column: string }) {
  const show = (row: Row) => {
    const value = row[column]
    return value == null ? <i>null</i> : plain(value)
  }
  if (before && after && before[column] !== after[column]) {
    return (
      <>
        <del>{show(before)}</del> <ins>{show(after)}</ins>
      </>
    )
  }
  if (!after && before) return <del>{show(before)}</del>
  if (!before && after) return <ins>{show(after)}</ins>
  return show((after ?? before)!)
}

function FileView({ file }: { file: FileChange }) {
  const { path, op, before, after, bytesBefore, bytesAfter } = file
  const readable = (op === 'create' || before !== undefined) && (op === 'delete' || after !== undefined)
  return (
    <section className="change">
      <h3>
        {plain(path)} <span>{{ create: 'new file', edit: 'edited', delete: 'deleted' }[op]}</span>
      </h3>
      {readable ? (
        <section className="grid diff" tabIndex={0} aria-label={`Changes in ${path}`} data-lenis-prevent-touch>
          <pre>
            {lines(before ?? '', after ?? '').map((line, i) => (
              <span key={i} className={line.kind}>
                <b aria-hidden="true">{{ same: ' ', gone: '-', new: '+', skip: ' ' }[line.kind]}</b>
                {plain(line.text)}
                {'\n'}
              </span>
            ))}
          </pre>
        </section>
      ) : (
        <p className="aside">
          Not shown as text. {count(bytesBefore, 'byte')} before, {count(bytesAfter, 'byte')} after.
        </p>
      )}
    </section>
  )
}
