/** Sortable, optionally searchable A2UI table drawn over the shared Table primitives. */
import { Input } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { A2UIFlatComponent } from '@deepseek-ai/dsh-util-a2ui-protocol'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { propArray, propBoolean, propText, readPointer, textOf, type A2UIRenderContext } from './context.ts'
import css from './A2UITable.module.css'

/** One declared column. */
interface TableColumn {
  /** Row member the column reads. */
  readonly key: string
  /** Header label. */
  readonly label: string
  /** Horizontal alignment of the column's cells. */
  readonly align: 'left' | 'center' | 'right'
  /** Whether the header offers a sort action. */
  readonly sortable: boolean
}

/** One rendered row. */
type TableRow = Readonly<Record<string, JsonValue>>

/**
 * Read the declared columns.
 * @param component - table component.
 * @param ctx - render context.
 * @returns the columns in declaration order.
 */
function columnsOf(component: A2UIFlatComponent, ctx: A2UIRenderContext): readonly TableColumn[] {
  const declared = propArray(component, 'columns', ctx) ?? []
  const columns: TableColumn[] = []
  for (const entry of declared) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue
    const key = entry['key']
    if (typeof key !== 'string' || key === '') continue
    const label = entry['label']
    const align = entry['align']
    columns.push({
      key,
      label: typeof label === 'string' && label !== '' ? label : key,
      align: align === 'center' || align === 'right' ? align : 'left',
      sortable: entry['sortable'] === true,
    })
  }
  return columns
}

/**
 * Read the rows, from the literal `rows` prop or the `rowsPath` pointer.
 * @param component - table component.
 * @param ctx - render context.
 * @returns every row record the surface declares.
 */
function rowsOf(component: A2UIFlatComponent, ctx: A2UIRenderContext): readonly TableRow[] {
  const declared = propArray(component, 'rows', ctx)
  const rowsPath = propText(component, 'rowsPath', ctx)
  const source = declared ?? (rowsPath === undefined ? undefined : readPointer(rowsPath, ctx))
  if (!Array.isArray(source)) return []
  return source.filter((entry): entry is TableRow =>
    typeof entry === 'object' && entry !== null && !Array.isArray(entry))
}

/** Compare two cells: numerically when both are numbers, otherwise as text. */
function compareCells(left: JsonValue | undefined, right: JsonValue | undefined): number {
  if (typeof left === 'number' && typeof right === 'number') return left - right
  return textOf(left).localeCompare(textOf(right))
}

/**
 * Render one table component.
 * @param props - the table component and the render context.
 * @returns the table, or its empty state when no row survives the search.
 */
export function A2UITable({ component, ctx }: {
  readonly component: A2UIFlatComponent
  readonly ctx: A2UIRenderContext
}) {
  const columns = columnsOf(component, ctx)
  const view = ctx.tableViews[component.id] ?? {}
  const query = view.query ?? ''
  const searchable = propBoolean(component, 'searchable', ctx) === true
  const sortBy = view.sortBy
  const sortDir = view.sortDir ?? 'asc'
  const rows = rowsOf(component, ctx)
  const needle = query.toLowerCase()
  const filtered = needle === ''
    ? rows
    : rows.filter(row => columns.some(column => textOf(row[column.key]).toLowerCase().includes(needle)))
  const sorted = sortBy === undefined
    ? filtered
    : [...filtered].sort((left, right) => {
      const order = compareCells(left[sortBy], right[sortBy])
      return sortDir === 'desc' ? -order : order
    })

  if (sorted.length === 0 && !searchable) return <p className={css.empty}>{ctx.t('table.empty')}</p>

  return (
    <div className={css.root}>
      {searchable && (
        <div className={css.search}>
          <Input
            value={query}
            placeholder={ctx.t('table.search')}
            aria-label={ctx.t('table.search')}
            disabled={ctx.disabled}
            onChange={(event) => {
              ctx.onTableView(component.id, { ...view, query: event.currentTarget.value })
            }}
          />
        </div>
      )}
      {sorted.length === 0
        ? <p className={css.empty}>{ctx.t('table.empty')}</p>
        : (
          <div className={css.scroller}>
            <table className={css.table}>
              <thead>
                <tr>
                  {columns.map((column) => {
                    const active = sortBy === column.key
                    return (
                      <th
                        key={column.key}
                        scope="col"
                        data-align={column.align}
                        aria-sort={active ? (sortDir === 'asc' ? 'ascending' : 'descending') : 'none'}
                      >
                        {column.sortable
                          ? (
                            <button
                              type="button"
                              className={css.sortButton}
                              data-sort={active ? sortDir : 'none'}
                              disabled={ctx.disabled}
                              aria-label={ctx.t(active && sortDir === 'asc' ? 'table.sortDescending' : 'table.sortAscending')}
                              onClick={() => {
                                ctx.onTableView(component.id, {
                                  ...view,
                                  sortBy: column.key,
                                  sortDir: active && sortDir === 'asc' ? 'desc' : 'asc',
                                })
                              }}
                            >
                              {column.label}
                            </button>
                          )
                          : column.label}
                      </th>
                    )
                  })}
                </tr>
              </thead>
              <tbody>
                {sorted.map(row => (
                  <tr key={JSON.stringify(row)}>
                    {columns.map(column => (
                      <td key={column.key} data-align={column.align}>{textOf(row[column.key])}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
    </div>
  )
}
