// Merging two contact cards: the rules, with no database in them so each one can be tested.
//
//  CONTACT_LINKS  every place a contact's id is kept, and what a merge does there. The database function that does the
//                 moving (supabase/contact-merge-2026-12.sql, crm_contact_link_rules) holds the same list; a test keeps
//                 the two equal, and the function itself refuses to merge when the live database has a link neither knows.
//  FIELD_RULES    one rule for every field on a card. A new card field with no rule fails the test.
//  planMerge      what the kept card will look like, and what could not be combined (kept as "Also on file" in its notes).
//
// The rule the owner set: a merge never loses data.
import { companyKey } from './contact-match';

export type LinkHow = 'move' | 'fold' | 'array' | 'json' | 'text' | 'cache' | 'own';
export interface ContactLink {
  t: string; c: string; how: LinkHow; k?: string;
  /** Plain words for the merge window ("filed emails"). Links with no words are not worth a line of their own. */
  say?: string;
}

export const CONTACT_LINKS: ContactLink[] = [
  { t: 'crm_campaign_enrollments', c: 'client_id', how: 'fold', say: 'campaign enrollments' },
  { t: 'crm_action_plan_enrollments', c: 'client_id', how: 'fold', say: 'action plans' },
  { t: 'crm_client_activities', c: 'client_id', how: 'fold', say: 'activity notes' },
  { t: 'crm_contact_lock_exceptions', c: 'client_id', how: 'fold' },
  { t: 'crm_drive_doc_links', c: 'client_id', how: 'fold', say: 'linked documents' },
  { t: 'crm_lead_sla_alerts', c: 'client_id', how: 'fold' },
  { t: 'crm_listing_contacts', c: 'client_id', how: 'fold', say: 'property contact roles' },
  { t: 'crm_need_matches', c: 'client_id', how: 'fold', say: 'property matches' },
  { t: 'crm_tag_review_skips', c: 'row_id', how: 'fold' },
  { t: 'crm_campaign_sends', c: 'client_id', how: 'move', say: 'campaign emails' },
  { t: 'crm_action_plan_sends', c: 'client_id', how: 'move', say: 'action plan emails' },
  { t: 'site_visitor_links', c: 'client_id', how: 'move', say: 'website visitor links' },
  { t: 'email_tracking_events', c: 'client_id', how: 'move', say: 'opens and clicks' },
  { t: 'crm_activity', c: 'client_id', how: 'move', say: 'timeline entries' },
  { t: 'crm_call_log', c: 'contact_id', how: 'move', say: 'calls' },
  { t: 'crm_calls', c: 'client_id', how: 'move', say: 'calls' },
  { t: 'crm_client_docs', c: 'client_id', how: 'move', say: 'files' },
  { t: 'crm_deal_emails', c: 'client_id', how: 'move', say: 'filed emails' },
  { t: 'crm_deals', c: 'client_id', how: 'move', say: 'deals' },
  { t: 'crm_form_submissions', c: 'client_id', how: 'move', say: 'forms' },
  { t: 'crm_owner_reports', c: 'client_id', how: 'move', say: 'owner reports' },
  { t: 'crm_property_tenants', c: 'contact_id', how: 'move', say: 'tenant records' },
  { t: 'crm_prospective_properties', c: 'contact_id', how: 'move', say: 'properties (as the broker contact)' },
  { t: 'crm_prospective_properties', c: 'owner_client_id', how: 'move', say: 'properties (as the owner)' },
  { t: 'crm_secure_requests', c: 'client_id', how: 'move', say: 'secure document requests' },
  { t: 'crm_tasks', c: 'client_id', how: 'move', say: 'tasks' },
  { t: 'crm_text_messages', c: 'contact_id', how: 'move', say: 'texts' },
  { t: 'email_lead_imports', c: 'client_id', how: 'move', say: 'lead emails' },
  { t: 'site_contact_alerts', c: 'client_id', how: 'move', say: 'website visit alerts' },
  { t: 'crm_note_history', c: 'entity_id', how: 'move', say: 'note edits' },
  { t: 'crm_notifications', c: 'entity_id', how: 'move' },
  { t: 'crm_clients', c: 'tagged_contact_ids', how: 'array', say: 'tags on other contacts' },
  { t: 'crm_client_activities', c: 'tagged_contact_ids', how: 'array', say: 'tags in notes' },
  { t: 'crm_deal_meetings', c: 'attendee_ids', how: 'array', say: 'meetings' },
  { t: 'crm_deals', c: 'additional_contact_ids', how: 'array', say: 'deals (as an added contact)' },
  { t: 'crm_deals', c: 'tagged_contact_ids', how: 'array', say: 'tags on deals' },
  { t: 'crm_listing_vendors', c: 'tagged_contact_ids', how: 'array', say: 'tags on vendors' },
  { t: 'crm_listings', c: 'tagged_contact_ids', how: 'array', say: 'tags on properties' },
  { t: 'crm_property_tenants', c: 'tagged_contact_ids', how: 'array', say: 'tags on tenants' },
  { t: 'office_suites', c: 'tagged_contact_ids', how: 'array', say: 'tags on suites' },
  { t: 'crm_scheduled_emails', c: 'payload', how: 'json', k: 'clientId', say: 'send-later emails' },
  { t: 'site_events', c: 'meta', how: 'json', k: 'client_id' },
  { t: 'crm_email_drafts', c: 'draft_key', how: 'text', say: 'email drafts' },
  { t: 'crm_engagement_cache', c: 'payload', how: 'cache' },
  { t: 'crm_contact_review', c: 'client_a', how: 'own' },
  { t: 'crm_contact_review', c: 'client_b', how: 'own' },
  { t: 'crm_contact_merges', c: 'keeper', how: 'own' },
];

/** "12 filed emails · 3 calls · 1 deal" from the database's counts ({ "table.column": n }), biggest first. */
export function describeLinks(counts: Record<string, number> | null | undefined): { say: string; n: number }[] {
  const bySay = new Map<string, number>();
  for (const [key, n] of Object.entries(counts ?? {})) {
    if (!(n > 0)) continue;
    const link = CONTACT_LINKS.find(l => `${l.t}.${l.c}` === key);
    if (!link?.say) continue;
    bySay.set(link.say, (bySay.get(link.say) ?? 0) + n);
  }
  return [...bySay].map(([say, n]) => ({ say, n })).sort((a, b) => b.n - a.n || a.say.localeCompare(b.say));
}
// "1 deal", "1,250 properties (as the owner)": the count and its words, for the screen.
const ONE: Record<string, string> = {
  'opens and clicks': 'open or click', 'timeline entries': 'timeline entry', 'property matches': 'property match',
  'properties (as the broker contact)': 'property (as the broker contact)', 'properties (as the owner)': 'property (as the owner)',
};
export function countPhrase(n: number, say: string): string {
  if (n !== 1) return `${n.toLocaleString('en-US')} ${say}`;
  return `1 ${ONE[say] ?? say.replace(/^([a-z -]*?[a-z])s(?= \(| on | in |$)/, '$1')}`;
}
export const linkTotal = (counts: Record<string, number> | null | undefined) =>
  Object.values(counts ?? {}).reduce((a, n) => a + (n > 0 ? n : 0), 0);

// ───────────────────────────────────────── the card's own fields ─────────────────────────────────────────

export type Card = Record<string, unknown>;
export type FieldRule =
  | { how: 'locked' }                    // never set by a merge (the id, the workspace, the unsubscribe code)
  | { how: 'keeper' }                    // the kept card's value, always
  | { how: 'fill'; say?: string }        // the kept card's value; the duplicate's when the kept card has none.
                                         //   both filled and different → the duplicate's is written to "Also on file" (when `say`)
  | { how: 'group'; group: string }      // filled as a set from one card (an address is never half one card, half the other)
  | { how: 'union' }                     // lists: everything from both, once
  | { how: 'earliest' } | { how: 'latest' } | { how: 'or' }
  | { how: 'special' };                  // worked out by name in planMerge

export const FIELD_RULES: Record<string, FieldRule> = {
  id: { how: 'locked' }, business_unit: { how: 'locked' }, org_id: { how: 'locked' }, unsubscribe_token: { how: 'locked' },
  agent_id: { how: 'special' }, assigned_agent_ids: { how: 'special' },
  first_name: { how: 'special' }, last_name: { how: 'special' },
  email: { how: 'special' }, extra_emails: { how: 'special' }, unsubscribed_at: { how: 'special' }, tags: { how: 'special' },
  notes: { how: 'special' }, tagged_contact_ids: { how: 'special' }, phone: { how: 'special' }, cell_phone: { how: 'special' },
  type: { how: 'fill', say: 'Type' },
  business_name: { how: 'fill', say: 'Company' }, brokerage: { how: 'fill', say: 'Brokerage' }, license: { how: 'fill', say: 'License' },
  budget: { how: 'fill', say: 'Budget' }, size_range: { how: 'fill', say: 'Size' }, lead_source: { how: 'fill', say: 'Lead source' },
  lease_expiration_date: { how: 'fill', say: 'Lease expiration' }, birthday: { how: 'fill', say: 'Birthday' },
  lxp_follow_up_days: { how: 'fill' }, prospect_status: { how: 'fill', say: 'Prospect status' }, lxp_prospected_for: { how: 'fill' },
  visitor_id: { how: 'fill' },
  primary_phone: { how: 'fill' },
  address: { how: 'group', group: 'address' }, city: { how: 'group', group: 'address' }, state: { how: 'group', group: 'address' }, zip: { how: 'group', group: 'address' },
  req_size_min: { how: 'group', group: 'requirement' }, req_size_max: { how: 'group', group: 'requirement' },
  req_price_min: { how: 'group', group: 'requirement' }, req_price_max: { how: 'group', group: 'requirement' },
  req_submarkets: { how: 'group', group: 'requirement' }, req_deal_type: { how: 'group', group: 'requirement' },
  req_rate_max: { how: 'group', group: 'requirement' }, req_move_in_by: { how: 'group', group: 'requirement' },
  req_must_haves: { how: 'group', group: 'requirement' }, req_active: { how: 'group', group: 'requirement' },
  req_auto_match: { how: 'group', group: 'requirement' }, req_last_matched_at: { how: 'group', group: 'requirement' },
  utm_source: { how: 'group', group: 'website' }, utm_medium: { how: 'group', group: 'website' }, utm_campaign: { how: 'group', group: 'website' },
  utm_term: { how: 'group', group: 'website' }, utm_content: { how: 'group', group: 'website' }, referrer: { how: 'group', group: 'website' },
  landing_page: { how: 'group', group: 'website' }, page_path: { how: 'group', group: 'website' }, page_title: { how: 'group', group: 'website' },
  surface: { how: 'group', group: 'website' }, geo: { how: 'group', group: 'website' }, device: { how: 'group', group: 'website' },
  channel: { how: 'group', group: 'website' }, lead_site: { how: 'group', group: 'website' }, journey: { how: 'group', group: 'website' },
  first_touch: { how: 'group', group: 'website' }, click_ids: { how: 'group', group: 'website' }, env: { how: 'group', group: 'website' },
  time_on_site_sec: { how: 'group', group: 'website' }, page_views: { how: 'group', group: 'website' }, visit_count: { how: 'group', group: 'website' },
  asset_types: { how: 'union' }, tagged_listing_ids: { how: 'union' }, targeted_listing_ids: { how: 'union' },
  created_at: { how: 'earliest' }, review_requested_at: { how: 'earliest' }, second_touch_drafted_at: { how: 'earliest' },
  last_touched_at: { how: 'latest' }, targeted_at: { how: 'latest' },
  is_shared: { how: 'or' },
  lead_hold: { how: 'keeper' }, lead_hold_at: { how: 'keeper' }, lead_released_at: { how: 'keeper' },
};

// What counts as "this group is filled in" (settings like req_active are not, on their own, a requirement).
const GROUP_SIGNS: Record<string, string[]> = {
  address: ['address', 'city', 'zip'],
  requirement: ['req_size_min', 'req_size_max', 'req_price_min', 'req_price_max', 'req_submarkets', 'req_deal_type', 'req_rate_max', 'req_move_in_by', 'req_must_haves'],
  website: ['utm_source', 'utm_medium', 'utm_campaign', 'referrer', 'landing_page', 'page_path', 'lead_site', 'journey', 'first_touch', 'click_ids'],
};

const blank = (v: unknown): boolean =>
  v == null || (typeof v === 'string' && v.trim() === '') || (Array.isArray(v) && v.length === 0)
  || (typeof v === 'object' && !Array.isArray(v) && Object.keys(v as object).length === 0);
const str = (v: unknown) => (typeof v === 'string' ? v.trim() : v == null ? '' : String(v));
const lower = (v: unknown) => str(v).toLowerCase();
const digits = (v: unknown) => str(v).replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
const list = (v: unknown): string[] => (Array.isArray(v) ? v.filter(x => typeof x === 'string' && x.trim() !== '') as string[] : []);
const uniq = (xs: string[]) => { const seen = new Set<string>(); return xs.filter(x => { const k = x.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; }); };
const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const time = (v: unknown) => { const t = Date.parse(str(v)); return Number.isFinite(t) ? t : null; };
const PLACEHOLDER = /^(not ?available|unknown|n\/?a|none|no ?name|tbd|brochure|request)$/i;
const realName = (c: Card) => { const f = str(c.first_name), l = str(c.last_name); return (f || l) && !PLACEHOLDER.test(f) && !PLACEHOLDER.test(l) && !PLACEHOLDER.test(`${f}${l}`) ? `${f} ${l}`.trim() : ''; };

export const DEAD_TAG = 'Dead Email';

export interface MergeConflict { field: string; say: string; kept: string; other: string }
export interface MergeWarning { kind: 'unsubscribe' | 'bounced' | 'held-lead' | 'owner'; text: string }
export interface MergePlan {
  /** Only the fields that change on the kept card. Never a locked field. */
  patch: Card;
  /** Filled on both cards and different: the kept card's value stays, the duplicate's is written into the notes. */
  conflicts: MergeConflict[];
  /** Things the person should know before saying yes. */
  warnings: MergeWarning[];
}

export interface MergeContext {
  /** Addresses on the dead-address list (lowercase), looked up for both cards' emails. */
  deadEmails: ReadonlySet<string>;
  /** "Dec 4, 2026": written into the "Also on file" heading. */
  today: string;
}

/**
 * Work out the kept card after merging `dup` into `keeper`. Pure: reads nothing, writes nothing.
 * The database function applies `patch` and enforces the stop rules a second time.
 */
export function planMerge(keeper: Card, dup: Card, ctx: MergeContext): MergePlan {
  const out: Card = {};
  const conflicts: MergeConflict[] = [];
  const warnings: MergeWarning[] = [];
  const alsoOnFile: string[] = [];
  const conflict = (field: string, say: string, kept: unknown, other: unknown) => {
    conflicts.push({ field, say, kept: str(kept), other: str(other) });
    alsoOnFile.push(`${say}: ${str(other)}`);
  };

  // ── the plain rules ──
  for (const [field, rule] of Object.entries(FIELD_RULES)) {
    const k = keeper[field], d = dup[field];
    if (rule.how === 'fill') {
      if (blank(k) && !blank(d)) out[field] = d;
      else if (!blank(k) && !blank(d) && rule.say) {
        const equal = field === 'business_name' ? companyKey({ business_name: str(k) }) === companyKey({ business_name: str(d) }) && companyKey({ business_name: str(k) }) !== '' || lower(k) === lower(d) : lower(k) === lower(d);
        if (!equal) conflict(field, rule.say, k, d);
      }
    } else if (rule.how === 'union') {
      const merged = uniq([...list(k), ...list(d)]);
      if (!same(merged, list(k)) || (k == null && merged.length)) out[field] = merged;
    } else if (rule.how === 'earliest' || rule.how === 'latest') {
      const tk = time(k), td = time(d);
      if (td != null && (tk == null || (rule.how === 'earliest' ? td < tk : td > tk))) out[field] = d;
    } else if (rule.how === 'or') {
      if (!k && d) out[field] = true;
    }
  }

  // ── sets that travel together ──
  for (const group of Object.keys(GROUP_SIGNS)) {
    const has = (c: Card) => GROUP_SIGNS[group].some(f => !blank(c[f]));
    const fields = Object.entries(FIELD_RULES).filter(([, r]) => r.how === 'group' && r.group === group).map(([f]) => f);
    if (!has(keeper) && has(dup)) { for (const f of fields) if (!same(keeper[f], dup[f]) && dup[f] !== undefined) out[f] = dup[f]; }
    else if (has(keeper) && has(dup)) {
      if (group === 'address') {
        const line = (c: Card) => [str(c.address), [str(c.city), str(c.state)].filter(Boolean).join(', '), str(c.zip)].filter(Boolean).join(' · ');
        if (lower(line(keeper)).replace(/[^a-z0-9]/g, '') !== lower(line(dup)).replace(/[^a-z0-9]/g, '')) conflict('address', 'Address', line(keeper), line(dup));
      } else if (group === 'requirement') {
        const line = (c: Card) => [
          !blank(c.req_deal_type) && str(c.req_deal_type),
          (!blank(c.req_size_min) || !blank(c.req_size_max)) && `${str(c.req_size_min) || '?'}–${str(c.req_size_max) || '?'} SF`,
          (!blank(c.req_price_min) || !blank(c.req_price_max)) && `$${str(c.req_price_min) || '?'}–$${str(c.req_price_max) || '?'}`,
          !blank(c.req_rate_max) && `up to $${str(c.req_rate_max)}/SF`,
          list(c.req_submarkets).length > 0 && list(c.req_submarkets).join(', '),
          !blank(c.req_move_in_by) && `by ${str(c.req_move_in_by)}`,
          !blank(c.req_must_haves) && str(c.req_must_haves),
        ].filter(Boolean).join(' · ');
        if (line(keeper) !== line(dup)) conflict('requirement', 'A second space requirement', line(keeper), line(dup));
      } else {
        const line = (c: Card) => [str(c.lead_site), str(c.utm_source), str(c.utm_medium), str(c.utm_campaign), str(c.landing_page)].filter(Boolean).join(' · ');
        if (line(dup) && line(keeper) !== line(dup)) conflict('website', 'Also arrived through', line(keeper), line(dup));
      }
    }
  }

  // ── name: a real name beats a placeholder; two real names that differ are both kept on file ──
  const kn = realName(keeper), dn = realName(dup);
  if (!kn && dn) { out.first_name = str(dup.first_name); out.last_name = str(dup.last_name); }
  else if (kn && dn && lower(kn).replace(/[^a-z0-9]/g, '') !== lower(dn).replace(/[^a-z0-9]/g, '')) conflict('name', 'Name', kn, dn);

  // ── phones: an empty slot is filled; a number already on the kept card (in either slot) is not a conflict ──
  const kPhones = [digits(keeper.phone), digits(keeper.cell_phone)].filter(Boolean);
  let phone = str(keeper.phone), cell = str(keeper.cell_phone);
  for (const [slot, say] of [['phone', 'Phone'], ['cell_phone', 'Cell']] as const) {
    const v = str(dup[slot]); const dg = digits(v);
    if (!v || (dg && kPhones.includes(dg))) continue;
    if (slot === 'phone' && !phone) { phone = v; kPhones.push(dg); }
    else if (slot === 'cell_phone' && !cell) { cell = v; kPhones.push(dg); }
    else if (!phone) { phone = v; kPhones.push(dg); }
    else if (!cell) { cell = v; kPhones.push(dg); }
    else conflict(slot, say, slot === 'phone' ? keeper.phone : keeper.cell_phone, v);
  }
  if (phone !== str(keeper.phone)) out.phone = phone;
  if (cell !== str(keeper.cell_phone)) out.cell_phone = cell;

  // ── email, the stop, and the "Dead Email" tag ──
  const dead = (e: string) => ctx.deadEmails.has(e.toLowerCase());
  const kEmail = lower(keeper.email), dEmail = lower(dup.email);
  const kStopped = !blank(keeper.unsubscribed_at), dStopped = !blank(dup.unsubscribed_at);
  // The duplicate was stopped because its ADDRESS is dead, and the kept card has a different, working address.
  const bouncedOnly = dStopped && !kStopped && !!dEmail && dead(dEmail) && !!kEmail && kEmail !== dEmail && !dead(kEmail);
  const carryStop = dStopped && !bouncedOnly;
  if (!kEmail && dEmail) out.email = dEmail;
  const dupAddresses = uniq([dEmail, ...list(dup.extra_emails).map(e => e.toLowerCase())].filter(Boolean));
  const extras = uniq([...list(keeper.extra_emails), ...dupAddresses.filter(e => !(bouncedOnly && (dead(e) || e === dEmail)))])
    .filter(e => e.toLowerCase() !== (kEmail || dEmail));
  if (!same(extras, list(keeper.extra_emails))) out.extra_emails = extras;
  if (bouncedOnly) {
    alsoOnFile.push(`Old email (bounced, not used): ${dEmail}`);
    warnings.push({ kind: 'bounced', text: `The duplicate's address (${dEmail}) bounced. It is noted on the kept card but not used; the kept card stays mailable at ${kEmail}.` });
  }
  if (carryStop) {
    const tk = time(keeper.unsubscribed_at), td = time(dup.unsubscribed_at);
    if (tk == null || (td != null && td < tk)) out.unsubscribed_at = dup.unsubscribed_at;
    if (!kStopped) warnings.push({ kind: 'unsubscribe', text: 'The duplicate is unsubscribed (or its only address bounced), so the kept card will be unsubscribed too.' });
  }
  const dupTags = list(dup.tags).filter(t => !(t === DEAD_TAG && bouncedOnly));
  const tags = uniq([...list(keeper.tags), ...dupTags]);
  if (!same(tags, list(keeper.tags))) out.tags = tags;

  // ── owner: the kept card's owner stays; the duplicate's owner stays on as a backup so nobody loses the contact ──
  const kOwner = str(keeper.agent_id), dOwner = str(dup.agent_id);
  if (!kOwner && dOwner) out.agent_id = dOwner;
  const owner = kOwner || dOwner;
  const backups = uniq([...list(keeper.assigned_agent_ids), ...list(dup.assigned_agent_ids), ...(dOwner && dOwner !== owner ? [dOwner] : [])]).filter(id => id !== owner);
  if (!same(backups, list(keeper.assigned_agent_ids))) out.assigned_agent_ids = backups;
  if (kOwner && dOwner && kOwner !== dOwner) warnings.push({ kind: 'owner', text: 'The two cards have different owners. The kept card keeps its owner; the other owner stays on as a backup.' });
  if (dup.lead_hold === true && keeper.lead_hold !== true) warnings.push({ kind: 'held-lead', text: 'The duplicate is a new lead still held for the broker. After the merge its details are on the kept card, which the team can see.' });

  // ── contacts tagged on the card: both lists, never the two cards themselves ──
  const tagged = uniq([...list(keeper.tagged_contact_ids), ...list(dup.tagged_contact_ids)]).filter(id => id !== str(keeper.id) && id !== str(dup.id));
  if (!same(tagged, list(keeper.tagged_contact_ids))) out.tagged_contact_ids = tagged;

  // ── notes: the kept card's, then the duplicate's, then everything that could not be combined ──
  const parts = [str(keeper.notes)];
  const dNotes = str(dup.notes);
  if (dNotes && lower(dNotes) !== lower(keeper.notes) && !lower(keeper.notes).includes(lower(dNotes))) parts.push(`— Notes from a merged duplicate card (${ctx.today}) —\n${dNotes}`);
  if (alsoOnFile.length) parts.push(`— Also on file, from a merged duplicate card (${ctx.today}) —\n${alsoOnFile.join('\n')}`);
  const notes = parts.filter(Boolean).join('\n\n');
  if (notes !== str(keeper.notes)) out.notes = notes;

  for (const f of Object.keys(out)) if (FIELD_RULES[f]?.how === 'locked' || FIELD_RULES[f]?.how === 'keeper') delete out[f];
  return { patch: out, conflicts, warnings };
}

// ───────────────────────────────────────── plain words for the preview ─────────────────────────────────────────

/** What "combined" means for each place two rows can clash, in words for the person looking at the preview. */
const FOLD_SAY: Record<string, string> = {
  crm_campaign_enrollments: 'Both cards are in the same campaign: one enrollment is kept, with the send history of both',
  crm_action_plan_enrollments: 'Both cards are on the same action plan: the further-along one is kept, with the history of both',
  crm_client_activities: 'Both cards have a team note from the same sheet: the two notes are joined',
  crm_contact_lock_exceptions: 'The same person was given access to both cards',
  crm_drive_doc_links: 'The same document is linked to both cards',
  crm_lead_sla_alerts: 'The same new-lead reminder went out for both cards',
  crm_listing_contacts: 'Both cards have the same role on the same property',
  crm_need_matches: 'The same property was matched to both cards',
  crm_tag_review_skips: 'The same tag suggestion was skipped on both cards',
  crm_email_drafts: 'The same person has an unsent draft to both cards: the newer draft is kept',
};
export function describeFolds(folded: { table?: string }[] | null | undefined): { say: string; n: number }[] {
  const by = new Map<string, number>();
  for (const f of folded ?? []) { const say = FOLD_SAY[String(f.table)] ?? `Two matching records were combined (${f.table})`; by.set(say, (by.get(say) ?? 0) + 1); }
  return [...by].map(([say, n]) => ({ say, n }));
}

const day = (v: unknown) => { const t = time(v); return t == null ? '' : new Date(t).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'America/Chicago' }); };
const SIMPLE: [string, string][] = [['email', 'Email'], ['phone', 'Phone'], ['cell_phone', 'Cell'], ['business_name', 'Company'], ['brokerage', 'Brokerage'],
  ['license', 'License'], ['type', 'Type'], ['budget', 'Budget'], ['size_range', 'Size'], ['lead_source', 'Lead source'],
  ['lease_expiration_date', 'Lease expiration'], ['birthday', 'Birthday'], ['prospect_status', 'Prospect status']];
const LISTS: [string, string][] = [['extra_emails', 'Other emails'], ['tags', 'Tags'], ['asset_types', 'Asset types']];

/** The changes a merge makes to the kept card, one line each, for the preview. `from` is empty when the field was blank. */
export function describeChanges(keeper: Card, patch: Card): { label: string; from: string; to: string }[] {
  const out: { label: string; from: string; to: string }[] = [];
  const seen = new Set<string>();
  const take = (...fields: string[]) => { const hit = fields.some(f => f in patch); fields.forEach(f => seen.add(f)); return hit; };
  const after = { ...keeper, ...patch };
  const person = (c: Card) => `${str(c.first_name)} ${str(c.last_name)}`.trim();
  if (take('first_name', 'last_name')) out.push({ label: 'Name', from: person(keeper), to: person(after) });
  for (const [f, label] of SIMPLE) if (take(f)) out.push({ label, from: str(keeper[f]), to: str(patch[f]) });
  for (const [f, label] of LISTS) if (take(f)) out.push({ label, from: list(keeper[f]).join(', '), to: list(patch[f]).join(', ') });
  const group = (g: string) => Object.entries(FIELD_RULES).filter(([, r]) => r.how === 'group' && r.group === g).map(([f]) => f);
  const addr = (c: Card) => [str(c.address), [str(c.city), str(c.state)].filter(Boolean).join(', '), str(c.zip)].filter(Boolean).join(' · ');
  if (take(...group('address'))) out.push({ label: 'Address', from: addr(keeper), to: addr(after) });
  if (take(...group('requirement'))) out.push({ label: 'Space requirement', from: '', to: 'comes over from the duplicate' });
  if (take(...group('website'))) out.push({ label: 'Website visit details', from: '', to: 'come over from the duplicate' });
  if (take('unsubscribed_at')) out.push({ label: 'Unsubscribed', from: blank(keeper.unsubscribed_at) ? 'no' : `since ${day(keeper.unsubscribed_at)}`, to: `yes, since ${day(patch.unsubscribed_at)}` });
  if (take('agent_id')) out.push({ label: 'Owner', from: '', to: 'the duplicate\'s owner' });
  if (take('assigned_agent_ids')) out.push({ label: 'Backup agents', from: String(list(keeper.assigned_agent_ids).length), to: String(list(patch.assigned_agent_ids).length) });
  if (take('notes')) out.push({ label: 'Notes', from: '', to: str(patch.notes).includes('— Also on file') ? 'the duplicate\'s notes and the details that could not be combined are added' : 'the duplicate\'s notes are added' });
  if (take('created_at')) out.push({ label: 'On file since', from: day(keeper.created_at), to: day(patch.created_at) });
  const rest = Object.keys(patch).filter(f => !seen.has(f)).length;
  if (rest) out.push({ label: 'Other details', from: '', to: `${rest} more carried over (last contact date, tagged properties and the like)` });
  // Two cards made on the same day differ only by the hour: "May 5 → May 5" tells the reader nothing.
  return out.filter(l => l.from !== l.to);
}

/** Which of two cards is the better one to keep: more linked records first, then more filled-in fields, then the older card. */
export function suggestKeeper<T extends Card>(cards: T[], linkCounts: Record<string, number>): T {
  const filled = (c: Card) => Object.entries(FIELD_RULES).filter(([f, r]) => r.how !== 'locked' && !blank(c[f])).length;
  return [...cards].sort((a, b) =>
    (linkCounts[str(b.id)] ?? 0) - (linkCounts[str(a.id)] ?? 0)
    || Number(!blank(b.email)) - Number(!blank(a.email))
    || filled(b) - filled(a)
    || (time(a.created_at) ?? 0) - (time(b.created_at) ?? 0))[0];
}
