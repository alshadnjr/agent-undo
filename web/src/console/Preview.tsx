import { useState } from 'react'
import type { FileChange, Preview as Shown, Row, RowChange, TableChange } from '../../../src/core/types.ts'
import { lines } from './diff.ts'
import { count } from './words.ts'

const FIRST = 8

export function Preview({ preview }: { preview: Shown }) {
  if (preview.kind === 'files') return preview.files.map((file) => <FileView key={file.path} file={file} />)
  if (preview.kind === 'drop') {
    return preview.tables.map(({ table, rowCount, rows }) => (
      <section key={table} className="change">
        <h4>
          {table} <span>the whole table goes, with {count(rowCount, 'row')}</span>
        </h4>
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
  const changed = new Set(rows.flatMap(({ before, after }) => Object.keys(after ?? {}).filter((c) => before && before[c] !== after![c])))
  const rank = (column: string) => (table.key.includes(column) ? 0 : changed.has(column) ? 1 : 2)
  const columns = Object.keys(sample).sort((a, b) => rank(a) - rank(b))
  const left = rows.length - FIRST

  return (
    <section className="change">
      <h4>
        {table.table} <span>{said.join(', ')}</span>
      </h4>
      <Grid label={`Changes in ${table.table}`} columns={columns} rows={all ? rows : rows.slice(0, FIRST)} />
      {left > 0 && !all && (
        <button type="button" className="more" onClick={() => setAll(true)}>
          Show {left} more
        </button>
      )}
      {more > 0 && (all || left <= 0) && <p className="aside">And {count(more, 'more row')} not listed here.</p>}
      {varies.length > 0 && (
        <p className="aside">
          {varies.join(', ')} will get a new value when it runs, such as the current time or the next free id.
        </p>
      )}
    </section>
  )
}

function Grid({ label, columns, rows }: { label: string; columns: string[]; rows: RowChange[] }) {
  return (
    // Focusable so that it can be scrolled from the keyboard.
    // biome-ignore lint/a11y/noNoninteractiveTabindex: scrollable region
    <div className="grid" tabIndex={0} role="region" aria-label={label} data-lenis-prevent-touch>
      <table>
        <thead>
          <tr>
            {columns.map((column) => (
              <th key={column} scope="col">
                {column}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map(({ op, before, after }, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: the list never changes order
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
    </div>
  )
}

function CellView({ before, after, column }: { before: Row | undefined; after: Row | undefined; column: string }) {
  const show = (row: Row) => row[column] ?? <i>null</i>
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
      <h4>
        {path} <span>{{ create: 'new file', edit: 'edited', delete: 'deleted' }[op]}</span>
      </h4>
      {readable ? (
        // biome-ignore lint/a11y/noNoninteractiveTabindex: scrollable region
        <div className="grid diff" tabIndex={0} role="region" aria-label={`Changes in ${path}`} data-lenis-prevent-touch>
          <pre>
            {lines(before ?? '', after ?? '').map((line, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: the list never changes order
              <span key={i} className={line.kind}>
                <b aria-hidden="true">{{ same: ' ', gone: '-', new: '+', skip: ' ' }[line.kind]}</b>
                {line.text}
                {'\n'}
              </span>
            ))}
          </pre>
        </div>
      ) : (
        <p className="aside">
          Not shown as text. {count(bytesBefore, 'byte')} before, {count(bytesAfter, 'byte')} after.
        </p>
      )}
    </section>
  )
}
