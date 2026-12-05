// Countdowns that are running right now ("Sending in 5… Undo"). The composer that owns a countdown lists it here; the bar
// that follows you around the CRM (components/crm/PendingSendBar.tsx) shows any whose own Undo button cannot be reached, for
// example because the email window was minimized. Browser only, one list per tab, nothing stored.

export type PendingSend = {
  id: number;
  /** "Derek" · "Derek +2": who it is going to. */
  label: string;
  seconds: number;
  /** Cancels the send (the composer's own Undo). */
  undo: () => void;
  /** Can the person see and press the composer's own Undo right now? Then the bar stays out of the way. */
  reachable: () => boolean;
};

const list = new Map<number, PendingSend>();
const subs = new Set<() => void>();
let seq = 0;
const emit = () => { for (const cb of [...subs]) { try { cb(); } catch { /* one listener must not stop the rest */ } } };

export function addPendingSend(e: Omit<PendingSend, 'id'>): { update: (seconds: number) => void; remove: () => void } {
  const id = ++seq;
  list.set(id, { ...e, id });
  emit();
  return {
    update(seconds: number) { const cur = list.get(id); if (cur && cur.seconds !== seconds) { list.set(id, { ...cur, seconds }); emit(); } },
    remove() { if (list.delete(id)) emit(); },
  };
}
export const pendingSends = (): PendingSend[] => [...list.values()];
export const hasPendingSend = (): boolean => list.size > 0;
export function subscribePendingSends(cb: () => void): () => void { subs.add(cb); return () => { subs.delete(cb); }; }

/** True when this element is on screen and nothing is covering its middle: a person could click it. */
export function elementReachable(el: Element | null | undefined): boolean {
  if (!el || typeof document === 'undefined') return false;
  const r = el.getBoundingClientRect();
  if (r.width < 1 || r.height < 1) return false; // display:none, or not laid out
  const x = r.left + r.width / 2, y = r.top + r.height / 2;
  if (x < 0 || y < 0 || x > window.innerWidth || y > window.innerHeight) return false;
  const top = document.elementFromPoint(x, y);
  return !!top && (top === el || el.contains(top));
}

/** "Derek" / "Derek +2" from the names or addresses an email is going to. */
export function sendingToLabel(people: string[]): string {
  const clean = people.map(s => s.trim()).filter(Boolean);
  if (!clean.length) return 'your recipient';
  const first = clean[0].replace(/\s*<[^>]*>\s*$/, '').replace(/^"|"$/g, '').trim() || clean[0];
  return clean.length > 1 ? `${first} +${clean.length - 1}` : first;
}
