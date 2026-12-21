export interface TableData {
  /** Names the table for screen readers (also shown above it). */
  caption: string;
  columns: readonly string[];
  /** Cells as text; the first cell of a row is its header. */
  rows: readonly (readonly string[])[];
}

/** The table fallback: the numbers a chart draws, as a plain table. */
export function DataTable({ data }: { data: TableData }) {
  return (
    <table className="chart-table">
      <caption>{data.caption}</caption>
      <thead>
        <tr>
          {data.columns.map((c, i) => (
            <th key={i} scope="col">
              {c}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {data.rows.map((row, r) => (
          <tr key={r}>
            {row.map((cell, i) =>
              i === 0 ? (
                <th key={i} scope="row">
                  {cell}
                </th>
              ) : (
                <td key={i}>{cell}</td>
              ),
            )}
          </tr>
        ))}
      </tbody>
    </table>
  );
}
