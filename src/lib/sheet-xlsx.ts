import type * as Y from 'yjs';
import { addr, cellKey, condRules, extMap, fmtMap, mergeList, tBold, tCols, validMap, type CellFmt, type CondRule, type MergeRange, type TabInfo, type ValidRule } from '@/lib/drive-sheet';

// "Download as Excel" for a My Drive sheet that KEEPS how it looks: fills, font colour / bold / italic / size, alignment, wrap, borders,
// column widths, row heights, merged ranges, frozen rows, dropdowns and conditional-format colours. The cell text is whatever the sheet shows (formulas already worked out).
// exceljs is loaded on demand, so this works in the browser (unsaved edits included) and in a script.

const DEF_W = 120;
const argb = (c?: string) => {
  if (!c) return undefined;
  const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(c.trim());
  if (!m) return undefined;
  const h = m[1].length === 3 ? m[1].split('').map(x => x + x).join('') : m[1];
  return `FF${h.toUpperCase()}`;
};
const isDateFmt = (nf: string) => !/[#0]/.test(nf.replace(/"[^"]*"/g, '')) && /[ymd]/i.test(nf);
const toDate = (v: string): Date | null => {
  let m = /^(\d{1,2})\.(\d{1,2})\.(\d{2})$/.exec(v.trim()); if (m) return new Date(Date.UTC(2000 + +m[3], +m[1] - 1, +m[2], 12));
  m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(v.trim()); if (m) return new Date(Date.UTC(+m[3], +m[1] - 1, +m[2], 12));
  return null;
};
const numeric = (v: string) => v !== '' && !Number.isNaN(Number(v.replace(/,/g, ''))) && !/^0\d/.test(v);

const quoted = (s: string) => `"${s.replace(/"/g, '""')}"`;
/** A sheet dropdown as Excel's list validation, or null when Excel cannot hold it (a comma or quote in a choice, or over 255 characters). */
const listValidation = (rule: ValidRule | null) => {
  if (!rule || rule.t !== 'list') return null;
  let formula: string;
  if (rule.src) {
    const m = /^(?:'?(.+?)'?!)?(\$?[A-Z]+\$?\d+:\$?[A-Z]+\$?\d+)$/i.exec(rule.src.trim());
    if (!m) return null;
    const range = m[2].replace(/\$/g, '').replace(/([A-Z]+)(\d+)/gi, '$$$1$$$2');
    formula = m[1] ? `'${m[1].replace(/'/g, "''")}'!${range}` : range;
  } else {
    const opts = rule.o ?? [];
    if (!opts.length || opts.some(o => /[,"]/.test(o)) || opts.join(',').length > 255) return null;
    formula = `"${opts.join(',')}"`;
  }
  return { type: 'list' as const, allowBlank: true, formulae: [formula], showErrorMessage: !rule.warn };
};
/** The same test as condMatch, written as an Excel formula about the range's top-left cell. */
const condFormula = (rule: CondRule): string => {
  const at = addr(rule.r1, rule.c1);
  if (rule.op === 'empty') return `LEN(${at})=0`;
  if (rule.op === 'notempty') return `LEN(${at})>0`;
  if (rule.op === 'contains') return `ISNUMBER(SEARCH(${quoted(rule.val.replace(/[~*?]/g, '~$&'))},${at}))`;
  const op = { gt: '>', lt: '<', ge: '>=', le: '<=', eq: '=', ne: '<>' }[rule.op];
  const val = rule.val.trim() !== '' && !Number.isNaN(Number(rule.val)) ? String(Number(rule.val)) : quoted(rule.val);
  return `AND(LEN(${at})>0,${at}${op}${val})`;
};

export async function sheetToXlsxBuffer(ydoc: Y.Doc, tabs: TabInfo[], gridOf: (t: TabInfo) => string[][]): Promise<ArrayBuffer> {
  const ExcelJS = (await import('exceljs')).default;
  const wb = new ExcelJS.Workbook();
  const merges = mergeList(ydoc).toArray().map(x => { try { return JSON.parse(x) as MergeRange; } catch { return null; } }).filter((x): x is MergeRange => !!x);
  const ext = extMap(ydoc), fm = fmtMap(ydoc), vm = validMap(ydoc);
  const used = new Set<string>();
  for (const t of tabs) {
    let name = t.name.slice(0, 31).replace(/[\\/?*[\]:]/g, ' ').trim() || 'Sheet';
    while (used.has(name.toLowerCase())) name = `${name.slice(0, 28)} ${used.size + 1}`;
    used.add(name.toLowerCase());
    const ws = wb.addWorksheet(name);
    const grid = gridOf(t);
    const bold = tBold(t.map), cols = tCols(t.map);
    const fmtOf = (r: number, c: number): CellFmt => { try { const s = fm.get(`${t.id}|${r}:${c}`); return s ? JSON.parse(s) as CellFmt : {}; } catch { return {}; } };
    // the used area: the text, plus anything that only carries a look (the coloured bands)
    let maxR = grid.length, maxC = Math.max(0, ...grid.map(r => r.length));
    const prefix = `${t.id}|`;
    fm.forEach((_v, k) => { if (k.startsWith(prefix)) { const [r, c] = k.slice(prefix.length).split(':').map(Number); if (r + 1 > maxR) maxR = r + 1; if (c + 1 > maxC) maxC = c + 1; } });
    maxR = Math.min(maxR, 5000); maxC = Math.min(maxC, 60);
    // inside a merged range only the top-left cell carries text and look (like Excel's own files)
    const slave = new Set<string>();
    for (const m of merges) if (m.tab === t.id) for (let r = m.r1; r <= m.r2; r++) for (let c = m.c1; c <= m.c2; c++) if (r !== m.r1 || c !== m.c1) slave.add(`${r}:${c}`);
    const drops: { r: number; c: number; drop: NonNullable<ReturnType<typeof listValidation>> }[] = [];
    for (let r = 0; r < maxR; r++) {
      const row = ws.getRow(r + 1);
      const h = Number(ext.get(`${t.id}|rh|${r}`));
      if (h > 0) row.height = Math.round(h * 75) / 100;
      for (let c = 0; c < maxC; c++) {
        if (slave.has(`${r}:${c}`)) continue;
        const v = grid[r]?.[c] ?? '';
        const f = fmtOf(r, c);
        const isB = !!bold.get(cellKey(r, c));
        let drop: ReturnType<typeof listValidation> = null;
        try { drop = listValidation(JSON.parse(vm.get(`${t.id}|${r}:${c}`) ?? 'null') as ValidRule | null); } catch { /* unreadable rule: no dropdown */ }
        if (v === '' && !Object.keys(f).length && !isB && !drop) continue;
        const cell = row.getCell(c + 1);
        if (drop) drops.push({ r, c, drop });
        if (v !== '') { const dt = f.xf && isDateFmt(f.xf) ? toDate(v) : null; cell.value = dt ?? (numeric(v) ? Number(v.replace(/[$,]/g, '')) : v); }
        if (f.xf) cell.numFmt = f.xf;
        const bg = argb(f.bg), fg = argb(f.fg);
        if (bg) cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: bg } };
        const fname = f.fn ?? (f.ff && f.ff !== 'Default' ? f.ff : undefined);
        if (isB || f.i || f.u || f.s || fg || f.fs || fname) cell.font = { name: fname, bold: isB || undefined, italic: f.i ? true : undefined, underline: f.u ? true : undefined, strike: f.s ? true : undefined, color: fg ? { argb: fg } : undefined, size: f.fs ? Math.round(f.fs * 75) / 100 : fname ? 10 : undefined };
        if (f.al || f.wr || f.va) cell.alignment = { horizontal: f.al === 'c' ? 'center' : f.al === 'r' ? 'right' : f.al === 'l' ? 'left' : undefined, vertical: f.va === 't' ? 'top' : f.va === 'b' ? 'bottom' : f.va === 'm' ? 'middle' : undefined, wrapText: f.wr ? true : undefined };
        if (f.bd) { const thin = { style: 'thin' as const, color: { argb: argb(f.bdc) ?? 'FF9CA3AF' } }; cell.border = { left: f.bd.includes('l') ? thin : undefined, right: f.bd.includes('r') ? thin : undefined, top: f.bd.includes('t') ? thin : undefined, bottom: f.bd.includes('b') ? thin : undefined }; }
      }
    }
    // Dropdowns go in as whole column runs: left to itself exceljs sorts "B10" before "B9" and writes overlapping ranges.
    const dv = (ws as unknown as { dataValidations: { add(ref: string, v: object): void } }).dataValidations;
    drops.sort((a, b) => a.c - b.c || a.r - b.r);
    for (let i = 0, j = 0; i < drops.length; i = j) {
      const first = drops[i], same = JSON.stringify(first.drop);
      for (j = i + 1; j < drops.length && drops[j].c === first.c && drops[j].r === first.r + (j - i) && JSON.stringify(drops[j].drop) === same; j++);
      dv.add(j - i > 1 ? `${addr(first.r, first.c)}:${addr(drops[j - 1].r, first.c)}` : addr(first.r, first.c), first.drop);
    }
    for (let c = 0; c < maxC; c++) { const w = Number(cols.get(String(c))); ws.getColumn(c + 1).width = Math.max(4, Math.round(((w > 0 ? w : DEF_W) - 5) / 7 * 100) / 100); }
    for (const m of merges) if (m.tab === t.id && m.r2 < maxR && m.c2 < maxC) ws.mergeCells(m.r1 + 1, m.c1 + 1, m.r2 + 1, m.c2 + 1);
    try { const pg = JSON.parse(ext.get(`${t.id}|page`) ?? 'null'); if (pg) ws.pageSetup = { ...ws.pageSetup, ...Object.fromEntries(Object.entries(pg).filter(([, v]) => v !== undefined && v !== null)) }; } catch { /* default print setup */ }
    // In the editor a later rule wins; in Excel the lowest priority number does.
    const rules = condRules(ydoc, t.id);
    rules.forEach((rule, i) => {
      const bg = argb(rule.bg), fg = argb(rule.fg);
      ws.addConditionalFormatting({
        ref: `${addr(rule.r1, rule.c1)}:${addr(rule.r2, rule.c2)}`,
        rules: [{ type: 'expression', priority: rules.length - i, formulae: [condFormula(rule)], style: {
          ...(bg ? { fill: { type: 'pattern' as const, pattern: 'solid' as const, bgColor: { argb: bg } } } : {}),
          ...(fg || rule.b ? { font: { color: fg ? { argb: fg } : undefined, bold: rule.b ? true : undefined } } : {}),
        } }],
      });
    });
    const frozen = Number(t.map.get('frozen')) || 0;
    if (frozen > 0) ws.views = [{ state: 'frozen', ySplit: frozen }];
  }
  return wb.xlsx.writeBuffer() as Promise<ArrayBuffer>;
}
