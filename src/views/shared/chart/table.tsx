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
    <table class="chart-table">
      <caption>{data.caption}</caption>
      <thead>
        <tr>
          {data.columns.map((c) => (
            <th scope="col">{c}</th>
          ))}
        </tr>
      </thead>
      <tbody>
        {data.rows.map((row) => (
          <tr>{row.map((cell, i) => (i === 0 ? <th scope="row">{cell}</th> : <td>{cell}</td>))}</tr>
        ))}
      </tbody>
    </table>
  );
}
