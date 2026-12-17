// Which of a contact's two numbers comes first: the one marked primary on their card, otherwise the cell.
type Numbers = { phone?: string | null; cell_phone?: string | null; primary_phone?: string | null };

export function phoneChoices(c: Numbers | null | undefined): Array<{ kind: 'cell' | 'work'; label: string; num: string }> {
  const cell = { kind: 'cell' as const, label: 'Cell', num: c?.cell_phone || '' };
  const work = { kind: 'work' as const, label: 'Business line', num: c?.phone || '' };
  return c?.primary_phone === 'work' && work.num.trim() ? [work, cell] : [cell, work];
}

/** The number to call or text first; '' when the contact has none. */
export function bestPhone(c: Numbers | null | undefined): string {
  return (phoneChoices(c).find(n => n.num.trim())?.num ?? '').trim();
}
