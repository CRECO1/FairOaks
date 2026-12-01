// The Excel file behind the Copilot's create_spreadsheet tool: tidy what the model sent, and build the .xlsx.
//
// Values are written as plain text or numbers, never as formulas, so nothing copied out of a listing or a
// web page can run when the file is opened.

export const SHEET_MAX_ROWS = 300;
export const SHEET_MAX_COLS = 20;
const CELL_MAX = 2000;

export type SheetCell = string | number;
export interface SheetSpec { title: string; fileName: string; columns: string[]; rows: SheetCell[][]; notes: string }

// Control characters make Excel call the whole file corrupt.
const clean = (v: unknown, max = CELL_MAX) => String(v ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim().slice(0, max);

/** Check and tidy the tool input. Too much is refused rather than cut, so a short file never passes as the whole list. */
export function parseSheetInput(input: Record<string, unknown>): SheetSpec | { error: string } {
  const title = clean(input.title, 120).replace(/\.xlsx$/i, '').replace(/\s+/g, ' ');
  if (!title) return { error: 'The spreadsheet needs a title.' };
  const columns = (Array.isArray(input.columns) ? input.columns : []).map(c => clean(c, 80));
  if (!columns.length || columns.some(c => !c)) return { error: 'Give `columns`: one heading for each column.' };
  if (columns.length > SHEET_MAX_COLS) return { error: `At most ${SHEET_MAX_COLS} columns.` };
  const raw = Array.isArray(input.rows) ? input.rows : [];
  if (!raw.length) return { error: 'Give `rows`: the data, one array per row, in the same order as the columns.' };
  if (raw.length > SHEET_MAX_ROWS) return { error: `At most ${SHEET_MAX_ROWS} rows in one spreadsheet.` };
  if (raw.some(r => !Array.isArray(r) || r.length > columns.length)) return { error: 'Every row must be an array with no more values than there are columns.' };
  const rows = (raw as unknown[][]).map(r => columns.map((_, i) => (typeof r[i] === 'number' && Number.isFinite(r[i]) ? (r[i] as number) : clean(r[i]))));
  // Parentheses are left out of the file name: they would end the markdown download link early.
  const base = title.replace(/[\\/:*?"<>|()[\]#%]+/g, ' ').replace(/\s+/g, ' ').trim() || 'Spreadsheet';
  return { title, fileName: `${base}.xlsx`, columns, rows, notes: clean(input.notes, 1000) };
}

/** Every email address and phone number anywhere in the sheet (headings and notes too), normalised (lower case / last ten digits). */
export function contactValues(spec: SheetSpec): { emails: string[]; phones: string[] } {
  const text = [spec.title, spec.columns.join(' | '), ...spec.rows.map(r => r.join(' | ')), spec.notes].join('\n');
  const emails = new Set((text.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi) ?? []).map(e => e.toLowerCase()));
  const phones = new Set((text.match(/(?:\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}(?!\d)/g) ?? []).map(p => p.replace(/\D/g, '').slice(-10)));
  return { emails: [...emails], phones: [...phones] };
}

export async function buildXlsx(spec: SheetSpec): Promise<Buffer> {
  const ExcelJS = (await import('exceljs')).default;
  const wb = new ExcelJS.Workbook();
  const tab = spec.title.replace(/[\\/*?:[\]']/g, ' ').slice(0, 31).trim();
  const ws = wb.addWorksheet(!tab || /^history$/i.test(tab) ? 'Sheet1' : tab, {
    views: [{ state: 'frozen', ySplit: 1 }],
    pageSetup: { orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0 },
  });
  ws.addRow(spec.columns);
  for (const r of spec.rows) ws.addRow(r);
  ws.columns.forEach((col, i) => {
    const longest = Math.max(spec.columns[i].length, ...spec.rows.map(r => String(r[i]).length));
    col.width = Math.min(48, Math.max(10, longest + 2));
  });
  ws.eachRow((row, n) => row.eachCell(cell => {
    cell.alignment = { vertical: 'top', wrapText: true };
    if (n === 1) {
      cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1F2937' } };
    } else if (typeof cell.value === 'string' && /^https?:\/\/\S+$/i.test(cell.value)) {
      cell.value = { text: cell.value, hyperlink: cell.value };
      cell.font = { color: { argb: 'FF1D4ED8' }, underline: true };
    }
  }));
  ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: spec.columns.length } };
  // Below a blank row, so sorting and filtering leave it where it is.
  if (spec.notes) {
    ws.addRow([]);
    const note = ws.addRow([spec.notes]);
    ws.mergeCells(note.number, 1, note.number, spec.columns.length);
    note.getCell(1).alignment = { vertical: 'top', wrapText: true };
    note.getCell(1).font = { italic: true };
    note.height = Math.min(120, 15 * Math.ceil(spec.notes.length / 90));
  }
  return Buffer.from(await wb.xlsx.writeBuffer());
}

/** The first name not already taken: "Land.xlsx", then "Land 2.xlsx". */
export function freeFileName(fileName: string, taken: string[]): string {
  const have = new Set(taken.map(n => n.toLowerCase()));
  const base = fileName.replace(/\.xlsx$/i, '');
  let name = fileName;
  for (let n = 2; have.has(name.toLowerCase()) && n < 100; n++) name = `${base} ${n}.xlsx`;
  return name;
}
