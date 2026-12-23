export type CsvRecord = { row: number; cells: string[] };
export type CsvProblem = { row: number; observed: string; fix: string };

/** Reads RFC 4180 records. Rows count from 1 and include blank ones, as a spreadsheet shows them. A row of empty cells is blank. */
export function parseCsv(text: string): { records: CsvRecord[] } | { problem: CsvProblem } {
  const records: CsvRecord[] = [];
  let cells: string[] = [];
  let row = 1;
  let at = 0;
  while (at < text.length) {
    let cell = "";
    if (text[at] === '"') {
      let end = text.indexOf('"', at + 1);
      while (end !== -1 && text[end + 1] === '"') end = text.indexOf('"', end + 2);
      if (end === -1) return { problem: { row, observed: `The quote opened in row ${row} is never closed.`, fix: "Add the closing quote" } };
      cell = text.slice(at + 1, end).replaceAll('""', '"');
      at = end + 1;
      if (at < text.length && !",\r\n".includes(text[at]!)) {
        return { problem: { row, observed: `Row ${row} has text after a closing quote.`, fix: "Put the whole value inside the quotes and double each quote inside it" } };
      }
    } else {
      const start = at;
      while (at < text.length && !",\r\n".includes(text[at]!)) at += 1;
      cell = text.slice(start, at);
      if (cell.includes('"')) {
        return { problem: { row, observed: `Row ${row} has a quote inside an unquoted value.`, fix: "Put the whole value inside quotes and double each quote inside it" } };
      }
    }
    cells.push(cell);
    if (text[at] === ",") {
      at += 1;
      if (at < text.length) continue;
      cells.push("");
    }
    if (cells.some(cell => cell !== "")) records.push({ row, cells });
    at += text.startsWith("\r\n", at) ? 2 : 1;
    cells = [];
    row += 1;
  }
  return { records };
}
