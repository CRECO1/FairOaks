import { TextSelection, type EditorState, type Transaction } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';

/**
 * Swap the table row holding the cursor with the one above (-1) or below (1); the cursor travels with it.
 * Returns null when there is nowhere to go: not in a table, at either end, a header row on either side, or merged cells that span rows.
 */
export function moveRowTr(state: EditorState, dir: -1 | 1): Transaction | null {
  const { $from } = state.selection;
  let d = $from.depth;
  while (d > 0 && $from.node(d).type.name !== 'tableRow') d--;
  if (d === 0) return null;
  const table = $from.node(d - 1);
  const i = $from.index(d - 1);
  const j = i + dir;
  if (j < 0 || j >= table.childCount) return null;
  const row = table.child(i);
  const other = table.child(j);
  for (const r of [row, other]) {
    for (let c = 0; c < r.childCount; c++) {
      const cell = r.child(c);
      if (cell.type.name === 'tableHeader' || (cell.attrs.rowspan ?? 1) > 1) return null;
    }
  }
  const from = $from.before(d);
  const start = dir < 0 ? from - other.nodeSize : from;
  const tr = state.tr.replaceWith(start, start + row.nodeSize + other.nodeSize, dir < 0 ? [row, other] : [other, row]);
  const moved = dir < 0 ? start : start + other.nodeSize;
  return tr.setSelection(TextSelection.near(tr.doc.resolve(moved + ($from.pos - from)))).scrollIntoView();
}

/** Alt+↑ / Alt+↓ moves the table row the cursor is in, as in Drive sheets. Outside a table the keys behave as usual. */
export function moveRowKeyDown(view: EditorView, ev: KeyboardEvent): boolean {
  if (!ev.altKey || ev.ctrlKey || ev.metaKey || ev.shiftKey || (ev.key !== 'ArrowUp' && ev.key !== 'ArrowDown') || !view.editable) return false;
  const tr = moveRowTr(view.state, ev.key === 'ArrowUp' ? -1 : 1);
  if (!tr) return false;
  view.dispatch(tr);
  return true;
}
