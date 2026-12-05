// "Contacts to complete": which cards are worth filling in first. A pure ranking over contacts the screen has already
// loaded (so it shows exactly the cards this person may see), with no database in it.
//
// Sized from the live data on 2026-12-04: 1,804 of 3,797 commercial contacts had no email and no phone, but 1,539 of
// those came in as whole lists (1,254 owner companies from county records, 285 broker firm cards from the Property DB).
// Listing those would bury the few dozen cards that matter, so cards from a bulk list with NOTHING on them are left to
// their own chips on the Contacts page ("Mail only", "No way to reach"), unless something ties them to live business.
import { hasEmail, hasMailingAddress, hasPhone, type ReachContact } from './contact-reach';

export interface CompleteContact extends ReachContact {
  id: string;
  first_name?: string | null;
  last_name?: string | null;
  business_name?: string | null;
  lead_source?: string | null;
  created_at?: string | null;
  last_touched_at?: string | null;
}

export type Missing = 'email' | 'phone' | 'name';
/** 1 owner of a property people asked about · 2 on a deal · 3 added recently, one at a time · 4 in touch this year · 5 the rest with one way to reach them */
export type Tier = 1 | 2 | 3 | 4 | 5;
export interface ToComplete<T> { contact: T; missing: Missing[]; tier: Tier; why: string }

export interface CompleteContext {
  /** Contact → the properties (with interest) it is the linked owner of, with no email to send the owner update to. */
  ownerOf: Map<string, string[]>;
  /** Contact → a deal it is on that is still open ("Buyer Purchase · Active"). */
  onDeal: Map<string, string>;
  /** Cards someone chose to skip (for 90 days). */
  skipped: Set<string>;
  now: number;
}

/** A lead source shared by this many cards is a list that was loaded in one go, not people added one at a time. */
export const BULK_SOURCE_MIN = 15;
const DAY = 86_400_000;
const PLACEHOLDER = /^(not ?available|unavailable|not ?provided|unknown|n\/?a|none|no ?name|tbd|brochure ?request)$/i;
const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
const when = (v: unknown) => { const t = Date.parse(text(v)); return Number.isFinite(t) ? t : null; };

/** A person is named on the card (not just a company, and not "Not available"). */
export function hasPersonName(c: CompleteContact): boolean {
  const f = text(c.first_name), l = text(c.last_name);
  return !!(f || l) && !PLACEHOLDER.test(f) && !PLACEHOLDER.test(l) && !PLACEHOLDER.test(`${f} ${l}`.trim());
}

export function missingOn(c: CompleteContact): Missing[] {
  const m: Missing[] = [];
  if (!hasEmail(c)) m.push('email');
  if (!hasPhone(c)) m.push('phone');
  if (!hasPersonName(c)) m.push('name');
  return m;
}

export interface CompleteResult<T> {
  rows: ToComplete<T>[];
  /** Cards from bulk lists with no email and no phone, not listed here: they have their own chips on the Contacts page. */
  leftOut: { mailOnly: number; nothing: number };
}

export function rankToComplete<T extends CompleteContact>(contacts: T[], ctx: CompleteContext): CompleteResult<T> {
  const bySource = new Map<string, number>();
  for (const c of contacts) { const s = text(c.lead_source).toLowerCase(); if (s) bySource.set(s, (bySource.get(s) ?? 0) + 1); }
  const bulk = (c: CompleteContact) => (bySource.get(text(c.lead_source).toLowerCase()) ?? 0) >= BULK_SOURCE_MIN;

  const rows: (ToComplete<T> & { at: number })[] = [];
  const leftOut = { mailOnly: 0, nothing: 0 };
  for (const c of contacts) {
    const missing = missingOn(c);
    const noEmail = missing.includes('email'), noPhone = missing.includes('phone');
    if (!noEmail && !noPhone) continue;                     // reachable both ways: nothing to chase
    if (ctx.skipped.has(c.id)) continue;
    const created = when(c.created_at), touched = when(c.last_touched_at);
    const owned = ctx.ownerOf.get(c.id), deal = ctx.onDeal.get(c.id);
    let tier: Tier, why: string;
    if (owned?.length && noEmail) {
      tier = 1;
      why = `Owner of ${owned.slice(0, 2).join(' and ')}${owned.length > 2 ? ` and ${owned.length - 2} more` : ''}. People have asked about it, and there is no email to send the owner update to.`;
    } else if (deal) {
      tier = 2; why = `On a deal: ${deal}`;
    } else if (created != null && ctx.now - created < 90 * DAY && !bulk(c)) {
      const days = Math.max(0, Math.floor((ctx.now - created) / DAY));
      tier = 3; why = days === 0 ? 'Added today' : days === 1 ? 'Added yesterday' : `Added ${days} days ago`;
    } else if (touched != null && ctx.now - touched < 365 * DAY) {
      tier = 4; why = `Last contact ${new Date(touched).toLocaleDateString('en-US', { month: 'short', year: 'numeric', timeZone: 'America/Chicago' })}`;
    } else if (noEmail && noPhone && bulk(c)) {
      if (hasMailingAddress(c)) leftOut.mailOnly++; else leftOut.nothing++;
      continue;
    } else {
      tier = 5; why = noEmail && noPhone ? 'No email or phone on the card' : noEmail ? 'Has a phone number, no email' : 'Has an email, no phone number';
    }
    rows.push({ contact: c, missing, tier, why, at: Math.max(touched ?? 0, created ?? 0) });
  }
  // Most pressing group first; inside a group, cards with nothing at all before cards missing one thing, then the newest.
  rows.sort((a, b) => a.tier - b.tier
    || Number(b.missing.includes('email') && b.missing.includes('phone')) - Number(a.missing.includes('email') && a.missing.includes('phone'))
    || b.at - a.at || a.contact.id.localeCompare(b.contact.id));
  return { rows: rows.map(({ at: _at, ...r }) => { void _at; return r; }), leftOut };
}

export const TIER_TITLE: Record<Tier, string> = {
  1: 'Owners of properties people have asked about',
  2: 'On an open deal',
  3: 'Added in the last 90 days',
  4: 'In touch this year',
  5: 'Everyone else with one thing missing',
};

/** The question placed in the Copilot's box for a card (the person sends it; nothing is sent by itself). */
export function copilotQuestion(c: CompleteContact & { city?: string | null; state?: string | null }): string {
  const who = [`${text(c.first_name)} ${text(c.last_name)}`.trim(), text(c.business_name)].filter(x => x && !PLACEHOLDER.test(x)).join(' at ') || 'this contact';
  const where = [text(c.address), text(c.city), text(c.state)].filter(Boolean).join(', ');
  const need = missingOn(c).filter(m => m !== 'name');
  const what = need.length === 2 ? 'a phone number and an email address' : need[0] === 'email' ? 'an email address' : 'a phone number';
  return `Find ${what} for ${who}${where ? ` (${where})` : ''}. Check the Texas state records and public sources, tell me where each detail came from, and do not change the card: I will add what looks right.`;
}
