// "Is this already on file?" — the one set of rules for spotting the same person or company twice, with no database
// in it so each rule can be tested. Used by the Merge duplicates window, Add contact, the spreadsheet import and the
// contact picker (POST /api/crm/contacts).
//
// Sized from the live data on 2026-12-04 (3,798 commercial contacts): no two cards shared an email, and 55 groups shared
// a phone number but 53 of those were different people on one office line. So a shared phone ALONE is never a match;
// it only counts together with the same name.

export interface MatchContact {
  id?: string;
  first_name?: string | null;
  last_name?: string | null;
  email?: string | null;
  extra_emails?: string[] | null;
  phone?: string | null;
  cell_phone?: string | null;
  business_name?: string | null;
  brokerage?: string | null;
  zip?: string | null;
}

/** Why two cards look like the same contact, strongest first. */
export type MatchKind = 'email' | 'name+phone' | 'name+company' | 'company' | 'name';
const STRENGTH: Record<MatchKind, number> = { email: 5, 'name+phone': 4, 'name+company': 4, company: 2, name: 1 };
/** Strong = safe to say "already on file". Weak (same company card, same name only) = "possibly the same, look". */
export const isStrong = (k: MatchKind) => STRENGTH[k] >= 4;

/** Plain words for a person: "same email address". */
export const MATCH_REASON: Record<MatchKind, string> = {
  email: 'same email address',
  'name+phone': 'same name and phone number',
  'name+company': 'same name and company',
  company: 'same company, no person named on either card',
  name: 'same name',
};

const txt = (v: unknown) => (typeof v === 'string' ? v : '');
// Words typed (or filled in by a web form) where a name or a company should be. They are not a name: two cards that share
// only "Not available" or "Brochure request" have nothing in common.
const PLACEHOLDER_NAME = /^(notavailable|unavailable|notprovided|unknown|na|none|noname|tbd|brochurerequest)$/;
// Dropped from the END of a company name only ("Smith Co" and "Smith" are the same firm; "Co-op Bank" keeps its "co").
const COMPANY_SUFFIX = new Set(['llc', 'lc', 'lp', 'llp', 'lllp', 'ltd', 'inc', 'incorporated', 'corp', 'corporation', 'co', 'company', 'pllc', 'plc', 'pc']);

export function emailsOf(c: MatchContact): string[] {
  const out: string[] = [];
  for (const raw of [c.email, ...(Array.isArray(c.extra_emails) ? c.extra_emails : [])]) {
    const e = txt(raw).toLowerCase().trim().replace(/,+$/, '');
    if (e && e.includes('@') && !out.includes(e)) out.push(e);
  }
  return out;
}

/** "johnsmith" for John Smith. Empty unless there is a first AND a last name (a lone "John" matches too many people). */
export function nameKey(c: MatchContact): string {
  const f = txt(c.first_name).toLowerCase().replace(/[^a-z0-9]/g, '');
  const l = txt(c.last_name).toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!f || !l || (f + l).length <= 4) return '';
  if (PLACEHOLDER_NAME.test(f + l) || PLACEHOLDER_NAME.test(f) || PLACEHOLDER_NAME.test(l)) return '';
  return `${f}|${l}`;
}

/** The company with punctuation, "The" and a trailing LLC / Inc / LP dropped: "ABC Holdings, L.L.C." → "abcholdings". */
export function companyKey(c: MatchContact): string {
  const raw = txt(c.business_name).trim() || txt(c.brokerage).trim();
  if (!raw) return '';
  const words = raw.toLowerCase().replace(/&/g, ' and ').replace(/\./g, '').replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter(Boolean);
  if (words[0] === 'the') words.shift();
  while (words.length > 1 && COMPANY_SUFFIX.has(words[words.length - 1])) words.pop();
  const key = words.join('');
  return key.length >= 4 && !PLACEHOLDER_NAME.test(key) ? key : '';
}

/** Ten-digit numbers only, so "(210) 555-1234", "210.555.1234" and "+1 210 555 1234" are one number. */
export function phonesOf(c: MatchContact): string[] {
  const out: string[] = [];
  for (const raw of [c.phone, c.cell_phone]) {
    const d = txt(raw).replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
    if (d.length === 10 && !out.includes(d)) out.push(d);
  }
  return out;
}

const hasPersonName = (c: MatchContact) => !!(txt(c.first_name).trim() || txt(c.last_name).trim());
const zip5 = (c: MatchContact) => txt(c.zip).replace(/\D/g, '').slice(0, 5);

/** Every key a card can be matched on. Two cards that share a key match, for that key's reason. */
export function matchKeys(c: MatchContact): { kind: MatchKind; key: string }[] {
  const keys: { kind: MatchKind; key: string }[] = [];
  for (const e of emailsOf(c)) keys.push({ kind: 'email', key: `e:${e}` });
  const n = nameKey(c);
  const co = companyKey(c);
  if (n) {
    for (const p of phonesOf(c)) keys.push({ kind: 'name+phone', key: `np:${n}|${p}` });
    if (co) keys.push({ kind: 'name+company', key: `nc:${n}|${co}` });
    keys.push({ kind: 'name', key: `n:${n}` });
  }
  if (!hasPersonName(c) && co) keys.push({ kind: 'company', key: `c:${co}` });
  return keys;
}

export type MatchIndex<T extends MatchContact> = Map<string, T[]>;

/** Index the contacts already on file once, then ask about many candidates (an import of 2,000 rows). */
export function buildMatchIndex<T extends MatchContact>(existing: T[]): MatchIndex<T> {
  const idx: MatchIndex<T> = new Map();
  for (const c of existing) addToMatchIndex(idx, c);
  return idx;
}
export function addToMatchIndex<T extends MatchContact>(idx: MatchIndex<T>, c: T): void {
  for (const { key } of matchKeys(c)) {
    const list = idx.get(key);
    if (list) list.push(c); else idx.set(key, [c]);
  }
}

export interface ContactMatch<T extends MatchContact> {
  contact: T;
  kind: MatchKind;
  strong: boolean;
  /** For a company match: both cards have the same mailing zip (the strongest company match). */
  sameZip?: boolean;
}

/** Who on file looks like this contact, strongest reason first. Never returns the candidate itself. */
export function findMatches<T extends MatchContact>(candidate: MatchContact, index: MatchIndex<T>): ContactMatch<T>[] {
  const best = new Map<T, MatchKind>();
  for (const { kind, key } of matchKeys(candidate)) {
    for (const other of index.get(key) ?? []) {
      if (candidate.id && other.id === candidate.id) continue;
      const had = best.get(other);
      if (!had || STRENGTH[kind] > STRENGTH[had]) best.set(other, kind);
    }
  }
  return [...best.entries()]
    .map(([contact, kind]) => ({ contact, kind, strong: isStrong(kind), ...(kind === 'company' ? { sameZip: !!zip5(candidate) && zip5(candidate) === zip5(contact) } : {}) }))
    .sort((a, b) => STRENGTH[b.kind] - STRENGTH[a.kind]);
}

export interface DuplicateGroup<T extends MatchContact> {
  /** The members' ids, sorted and joined: stable for the same set of cards. */
  key: string;
  kind: MatchKind;
  strong: boolean;
  members: T[];
}

/** Sorted "a|b" for a pair of ids, the form the "not duplicates" memory uses. */
export const pairKey = (a: string, b: string) => (a < b ? `${a}|${b}` : `${b}|${a}`);

// A key shared by this many cards is a common value (a big firm's name), not a sign that they are one contact.
const MAX_PER_KEY = 40;

/**
 * Every group of cards that look like the same contact. Strong reasons chain (A and B share an email, B and C share a
 * name and company → one group of three). Weak reasons never chain, and a weak group is left out when a strong group
 * already holds all its cards. `notDuplicates` holds pairs a person has already said are different people.
 */
export function groupDuplicates<T extends MatchContact & { id: string }>(contacts: T[], notDuplicates: Set<string> = new Set()): DuplicateGroup<T>[] {
  const byKey = new Map<string, { kind: MatchKind; members: T[] }>();
  for (const c of contacts) {
    for (const { kind, key } of matchKeys(c)) {
      const g = byKey.get(key);
      if (g) { if (!g.members.includes(c)) g.members.push(c); } else byKey.set(key, { kind, members: [c] });
    }
  }
  const parent = new Map<string, string>();
  const find = (id: string): string => { let r = id; while (parent.get(r) !== r) r = parent.get(r)!; parent.set(id, r); return r; };
  for (const c of contacts) parent.set(c.id, c.id);
  const bestKind = new Map<string, MatchKind>();   // by pair
  for (const { kind, members } of byKey.values()) {
    if (!isStrong(kind) || members.length < 2 || members.length > MAX_PER_KEY) continue;
    for (let i = 0; i < members.length; i++) for (let j = i + 1; j < members.length; j++) {
      const a = members[i].id, b = members[j].id;
      if (notDuplicates.has(pairKey(a, b))) continue;
      const pk = pairKey(a, b), had = bestKind.get(pk);
      if (!had || STRENGTH[kind] > STRENGTH[had]) bestKind.set(pk, kind);
      const ra = find(a), rb = find(b);
      if (ra !== rb) parent.set(ra, rb);
    }
  }
  const out: DuplicateGroup<T>[] = [];
  const strongGroups = new Map<string, T[]>();
  for (const c of contacts) { const r = find(c.id); const g = strongGroups.get(r); if (g) g.push(c); else strongGroups.set(r, [c]); }
  for (const members of strongGroups.values()) {
    if (members.length < 2) continue;
    let kind: MatchKind = 'name+company';
    let top = 0;
    for (let i = 0; i < members.length; i++) for (let j = i + 1; j < members.length; j++) {
      const k = bestKind.get(pairKey(members[i].id, members[j].id));
      if (k && STRENGTH[k] > top) { top = STRENGTH[k]; kind = k; }
    }
    out.push({ key: members.map(m => m.id).sort().join(','), kind, strong: true, members });
  }
  const seen = new Set(out.map(g => g.key));
  for (const { kind, members } of byKey.values()) {
    if (isStrong(kind) || members.length < 2 || members.length > MAX_PER_KEY) continue;
    // Split the cards that share this weak key into sets not yet told apart by a person.
    const local = new Map<string, string>(members.map(m => [m.id, m.id]));
    const lfind = (id: string): string => { let r = id; while (local.get(r) !== r) r = local.get(r)!; return r; };
    for (let i = 0; i < members.length; i++) for (let j = i + 1; j < members.length; j++) {
      if (notDuplicates.has(pairKey(members[i].id, members[j].id))) continue;
      const ra = lfind(members[i].id), rb = lfind(members[j].id);
      if (ra !== rb) local.set(ra, rb);
    }
    const sets = new Map<string, T[]>();
    for (const m of members) { const r = lfind(m.id); const s = sets.get(r); if (s) s.push(m); else sets.set(r, [m]); }
    for (const set of sets.values()) {
      if (set.length < 2) continue;
      if (new Set(set.map(m => find(m.id))).size === 1) continue;   // a strong group already holds all of them
      const key = set.map(m => m.id).sort().join(',');
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ key, kind, strong: false, members: set });
    }
  }
  return out.sort((a, b) => STRENGTH[b.kind] - STRENGTH[a.kind]);
}
