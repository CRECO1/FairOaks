// Merging two contact cards: the rules for the card's own fields, and the list of every place a contact's id is kept.
// No database needed (the merge itself is run for real by scripts/merge-contacts-db.test.ts on a throwaway database).
// Run: npx tsx scripts/merge-contacts.test.ts
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { CONTACT_LINKS, DEAD_TAG, FIELD_RULES, countPhrase, describeChanges, describeFolds, describeLinks, linkTotal, planMerge, suggestKeeper, type Card } from '../src/lib/merge-contacts-rules';
import structure from './fixtures/contact-links.json';

const today = 'Dec 4, 2026';
const none = { deadEmails: new Set<string>(), today };
const plan = (k: Card, d: Card, dead: string[] = []) => planMerge({ id: 'K', ...k }, { id: 'D', ...d }, { deadEmails: new Set(dead), today });

// ═══ 1. The list of links: the app and the database hold the same one ═══
const sql = readFileSync(resolve(process.cwd(), 'supabase/contact-merge-2026-12.sql'), 'utf8');
const listAt = sql.indexOf("select '[");
const inSql = JSON.parse(sql.slice(listAt + 8, sql.indexOf("]'::jsonb", listAt) + 1)) as { t: string; c: string; how: string; k?: string }[];
const sig = (r: { t: string; c: string; how: string; k?: string }) => `${r.t}.${r.c}:${r.how}:${r.k ?? ''}`;
assert.deepEqual(inSql.map(sig).sort(), CONTACT_LINKS.map(sig).sort(), 'supabase/contact-merge-2026-12.sql and CONTACT_LINKS must list the same links, handled the same way');
assert.equal(new Set(CONTACT_LINKS.map(r => `${r.t}.${r.c}`)).size, CONTACT_LINKS.length, 'no link is listed twice');

// ═══ 2. Every link the live database has (read 2026-12-04, structure only) has a rule ═══
const has = (t: string, c: string) => CONTACT_LINKS.some(r => r.t === t && r.c === c);
for (const fk of structure.foreign_keys) assert.ok(has(fk.table, fk.columns[0]), `a declared link with no rule: ${fk.table}.${fk.columns[0]}`);
for (const col of structure.id_columns) assert.ok(has(col.table, col.column), `an id column with no rule: ${col.table}.${col.column}`);
// A unique rule that includes the contact means two rows can clash when both cards have one: that link must be "fold".
const uniqueCols = (def: string) => (def.match(/\(([^()]*)\)(\s+WHERE.*)?$/)?.[1] ?? '').split(',').map(s => s.trim());
for (const r of CONTACT_LINKS.filter(x => x.how === 'move' || x.how === 'fold')) {
  const clash = structure.unique_indexes.some(u => u.table === r.t && uniqueCols(u.definition).includes(r.c));
  assert.equal(r.how, clash ? 'fold' : 'move', `${r.t}.${r.c}: ${clash ? 'has a unique rule with the contact in it, so two rows can clash: it must be combined ("fold")' : 'nothing can clash here: "move"'}`);
}

// ═══ 3. Every field on a card has a rule, and there is no rule for a field that does not exist ═══
const cardCols = structure.card_columns.map(c => c.column).sort();
assert.deepEqual(Object.keys(FIELD_RULES).sort(), cardCols, 'FIELD_RULES must name every column of crm_clients, and only those');

// ═══ 4. Blanks are filled; the kept card is never overwritten ═══
{
  const p = plan({ business_name: '', brokerage: 'KW', budget: null }, { business_name: 'Acme LLC', brokerage: 'Remax', budget: '$1M', lead_source: 'Website' });
  assert.equal(p.patch.business_name, 'Acme LLC');
  assert.equal(p.patch.budget, '$1M');
  assert.equal(p.patch.lead_source, 'Website');
  assert.ok(!('brokerage' in p.patch), 'a filled field on the kept card is not replaced');
  assert.deepEqual(p.conflicts.map(c => [c.field, c.kept, c.other]), [['brokerage', 'KW', 'Remax']]);
  assert.match(String(p.patch.notes), /Also on file, from a merged duplicate card \(Dec 4, 2026\) —\nBrokerage: Remax/, 'what could not be combined is written in the notes, never dropped');
}
assert.deepEqual(plan({ business_name: 'ABC Holdings LLC' }, { business_name: 'ABC Holdings, L.L.C.' }).conflicts, [], 'the same company written two ways is not a conflict');
assert.deepEqual(plan({ business_name: 'ABC Holdings' }, { business_name: 'abc holdings' }).patch, {}, 'two identical cards: nothing to write');
assert.deepEqual(plan({}, {}).patch, {});

// ═══ 5. Lists, dates, yes/no ═══
{
  const p = plan(
    { asset_types: ['Retail'], tagged_listing_ids: ['l1'], created_at: '2026-05-01T00:00:00Z', last_touched_at: '2026-06-01T00:00:00Z', is_shared: false, review_requested_at: null },
    { asset_types: ['retail', 'Office'], tagged_listing_ids: ['l2'], created_at: '2026-01-01T00:00:00Z', last_touched_at: '2026-03-01T00:00:00Z', is_shared: true, review_requested_at: '2026-02-02T00:00:00Z' });
  assert.deepEqual(p.patch.asset_types, ['Retail', 'Office'], 'both lists, each thing once (case ignored)');
  assert.deepEqual(p.patch.tagged_listing_ids, ['l1', 'l2']);
  assert.equal(p.patch.created_at, '2026-01-01T00:00:00Z', 'the earlier created date');
  assert.ok(!('last_touched_at' in p.patch), 'the later touch is already on the kept card');
  assert.equal(p.patch.is_shared, true);
  assert.equal(p.patch.review_requested_at, '2026-02-02T00:00:00Z');
  assert.equal(plan({ last_touched_at: '2026-01-01T00:00:00Z' }, { last_touched_at: '2026-09-01T00:00:00Z' }).patch.last_touched_at, '2026-09-01T00:00:00Z');
}

// ═══ 6. An address, a space requirement and website tracking each travel as a whole ═══
{
  const p = plan({ state: 'TX' }, { address: '1 Main St', city: 'Boerne', state: 'TX', zip: '78006' });
  assert.deepEqual([p.patch.address, p.patch.city, p.patch.zip], ['1 Main St', 'Boerne', '78006'], 'a card with no address takes the whole address');
  const q = plan({ address: '9 Oak Ave', city: 'San Antonio', zip: '78201' }, { address: '1 Main St', city: 'Boerne', state: 'TX', zip: '78006' });
  assert.ok(!('address' in q.patch) && !('city' in q.patch) && !('zip' in q.patch) && !('state' in q.patch), 'never half one address and half another');
  assert.deepEqual(q.conflicts.map(c => c.other), ['1 Main St · Boerne, TX · 78006']);
  assert.deepEqual(plan({ address: '1 Main St.', city: 'Boerne', zip: '78006' }, { address: '1 main st', city: 'BOERNE', zip: '78006' }).conflicts, [], 'the same address typed two ways is not a conflict');
  const r = plan({ req_active: true }, { req_size_min: 1000, req_size_max: 2500, req_deal_type: 'lease', req_submarkets: ['Boerne'], req_active: false, req_auto_match: true });
  assert.deepEqual([r.patch.req_size_min, r.patch.req_size_max, r.patch.req_deal_type, r.patch.req_active, r.patch.req_auto_match], [1000, 2500, 'lease', false, true], 'a requirement comes over with its own settings');
  const t = plan({ req_size_min: 500, req_deal_type: 'sale' }, { req_size_min: 1000, req_size_max: 2500, req_deal_type: 'lease' });
  assert.ok(!Object.keys(t.patch).some(k => k.startsWith('req_')), 'two requirements are not blended');
  assert.match(String(t.patch.notes), /A second space requirement: lease · 1000–2500 SF/);
  const w = plan({}, { utm_source: 'google', landing_page: '/listings', page_views: 4, visit_count: 2, device: 'mobile' });
  assert.deepEqual([w.patch.utm_source, w.patch.page_views, w.patch.device], ['google', 4, 'mobile']);
}

// ═══ 7. Names and phones ═══
assert.deepEqual((({ first_name, last_name }) => [first_name, last_name])(plan({ first_name: 'Not', last_name: 'Available' }, { first_name: 'Pat', last_name: 'Lee' }).patch), ['Pat', 'Lee'], 'a real name replaces a placeholder');
assert.deepEqual(plan({ first_name: 'Patricia', last_name: 'Lee' }, { first_name: 'Pat', last_name: 'Lee' }).conflicts.map(c => [c.say, c.other]), [['Name', 'Pat Lee']], 'two real names: the kept card\'s stays, the other is noted');
assert.deepEqual(plan({ first_name: 'Pat', last_name: 'Lee' }, { first_name: 'pat', last_name: 'LEE' }).patch, {});
assert.deepEqual(plan({ first_name: 'Pat', last_name: 'Lee' }, { first_name: 'Unknown', last_name: '' }).patch, {}, 'a placeholder never replaces a name');
{
  const p = plan({ phone: '(210) 555-0101' }, { phone: '210-555-0199', cell_phone: '2105550101' });
  assert.deepEqual([p.patch.phone, p.patch.cell_phone], [undefined, '210-555-0199'], 'the new number takes the empty slot; the number already on the card is not repeated');
  assert.deepEqual(p.conflicts, []);
  const q = plan({ phone: '(210) 555-0101', cell_phone: '(210) 555-0102' }, { phone: '(210) 555-0103' });
  assert.deepEqual(q.conflicts.map(c => [c.say, c.other]), [['Phone', '(210) 555-0103']], 'a third number has no slot: it is noted');
  assert.deepEqual(plan({}, { cell_phone: '(210) 555-0103' }).patch, { cell_phone: '(210) 555-0103' });
  assert.deepEqual(plan({ phone: '+1 (210) 555-0101' }, { phone: '210.555.0101' }).patch, {}, 'one number written two ways');
}

// ═══ 8. Email, unsubscribes and bounces: a stopped address stays stopped ═══
{
  // The kept card has no email: it takes the duplicate's, and its stop with it.
  const p = plan({}, { email: 'Pat@Acme.com', extra_emails: ['pat@home.net'], unsubscribed_at: '2026-10-10T00:00:00Z' });
  assert.deepEqual([p.patch.email, p.patch.extra_emails, p.patch.unsubscribed_at], ['pat@acme.com', ['pat@home.net'], '2026-10-10T00:00:00Z']);
  assert.ok(p.warnings.some(w => w.kind === 'unsubscribe'));
  // Both have one: the duplicate's becomes a second address.
  const q = plan({ email: 'pat@acme.com' }, { email: 'pat@home.net', extra_emails: ['PAT@acme.com', 'p@third.org'] });
  assert.deepEqual(q.patch, { extra_emails: ['pat@home.net', 'p@third.org'] }, 'the kept card\'s own address is not listed again as a second address');
  assert.deepEqual(q.warnings, []);
  // The person unsubscribed on the duplicate: the kept card is stopped too, at the EARLIER date if both are stopped.
  assert.equal(plan({ email: 'a@x.com' }, { email: 'b@x.com', unsubscribed_at: '2026-10-10T00:00:00Z' }).patch.unsubscribed_at, '2026-10-10T00:00:00Z');
  assert.equal(plan({ email: 'a@x.com', unsubscribed_at: '2026-11-11T00:00:00Z' }, { email: 'b@x.com', unsubscribed_at: '2026-10-10T00:00:00Z' }).patch.unsubscribed_at, '2026-10-10T00:00:00Z');
  assert.ok(!('unsubscribed_at' in plan({ email: 'a@x.com', unsubscribed_at: '2026-09-09T00:00:00Z' }, { email: 'b@x.com', unsubscribed_at: '2026-10-10T00:00:00Z' }).patch), 'the kept card\'s earlier stop stands');
  assert.ok(!('unsubscribed_at' in plan({ email: 'a@x.com', unsubscribed_at: '2026-09-09T00:00:00Z' }, { email: 'b@x.com' }).patch), 'a mailable duplicate never lifts the kept card\'s stop');
  // The duplicate's ADDRESS bounced (it is on the dead list) and the kept card has a different, working one.
  const b = plan({ email: 'good@x.com', tags: ['Broker'] }, { email: 'dead@x.com', extra_emails: ['other@x.com'], unsubscribed_at: '2026-10-10T00:00:00Z', tags: [DEAD_TAG, 'Tenant'] }, ['dead@x.com']);
  assert.ok(!('unsubscribed_at' in b.patch), 'a bounce on the duplicate\'s address does not stop the kept card\'s working address');
  assert.deepEqual(b.patch.extra_emails, ['other@x.com'], 'the dead address is not carried as a second address');
  assert.deepEqual(b.patch.tags, ['Broker', 'Tenant'], 'the "Dead Email" tag stays behind');
  assert.match(String(b.patch.notes), /Old email \(bounced, not used\): dead@x\.com/);
  assert.ok(b.warnings.some(w => w.kind === 'bounced'));
  // …but not when the kept card has no address of its own, or the same one, or its own is dead as well.
  for (const k of [{}, { email: 'dead@x.com' }, { email: 'alsodead@x.com' }]) {
    const c = plan(k, { email: 'dead@x.com', unsubscribed_at: '2026-10-10T00:00:00Z', tags: [DEAD_TAG] }, ['dead@x.com', 'alsodead@x.com']);
    assert.equal(c.patch.unsubscribed_at, '2026-10-10T00:00:00Z', `stays stopped (kept card: ${JSON.stringify(k)})`);
    assert.deepEqual(c.patch.tags, [DEAD_TAG]);
  }
  // A duplicate stopped for a reason that is NOT a dead address always stops the kept card.
  assert.equal(plan({ email: 'good@x.com' }, { email: 'b@x.com', unsubscribed_at: '2026-10-10T00:00:00Z' }, []).patch.unsubscribed_at, '2026-10-10T00:00:00Z');
}

// ═══ 9. Owner, tags on the card, notes ═══
{
  const p = plan({ agent_id: 'zack', assigned_agent_ids: ['brian'] }, { agent_id: 'robert', assigned_agent_ids: ['zack', 'brian', 'amy'] });
  assert.ok(!('agent_id' in p.patch), 'the kept card keeps its owner');
  assert.deepEqual(p.patch.assigned_agent_ids, ['brian', 'amy', 'robert'], 'the other owner stays on as a backup, so nobody loses the contact; the owner is not also a backup');
  assert.ok(p.warnings.some(w => w.kind === 'owner'));
  assert.equal(plan({}, { agent_id: 'robert' }).patch.agent_id, 'robert', 'a card with no owner takes the duplicate\'s');
  assert.deepEqual(plan({ agent_id: 'zack' }, { agent_id: 'zack' }).patch, {});
  assert.deepEqual(plan({ tagged_contact_ids: ['D', 'x'] }, { tagged_contact_ids: ['K', 'y'] }).patch.tagged_contact_ids, ['x', 'y'], 'a card never tags itself or the card it absorbed');
  const n = plan({ notes: 'Met at ICSC.' }, { notes: 'Wants 2,000 SF.' });
  assert.equal(n.patch.notes, 'Met at ICSC.\n\n— Notes from a merged duplicate card (Dec 4, 2026) —\nWants 2,000 SF.');
  assert.deepEqual(plan({ notes: 'Met at ICSC. Wants 2,000 SF.' }, { notes: 'wants 2,000 sf.' }).patch, {}, 'a note already on the kept card is not repeated');
  assert.equal(plan({}, { notes: 'Only the duplicate had notes.' }).patch.notes, '— Notes from a merged duplicate card (Dec 4, 2026) —\nOnly the duplicate had notes.');
  assert.ok(plan({ lead_hold: false }, { lead_hold: true }).warnings.some(w => w.kind === 'held-lead'));
}

// ═══ 10. A merge never sets what it must not ═══
{
  const everything: Card = Object.fromEntries(structure.card_columns.map(c => [c.column, c.udt_name.startsWith('_') ? ['dup'] : c.udt_name === 'bool' ? true : /^(int|numeric|float)/.test(c.udt_name) ? 7 : /^(timestamp|date)/.test(c.udt_name) ? '2026-01-01T00:00:00Z' : c.udt_name === 'jsonb' ? { a: 1 } : 'dup']));
  const p = planMerge({ id: 'K' }, { ...everything, id: 'D', email: 'dup@x.com', unsubscribed_at: null }, none);
  for (const locked of ['id', 'business_unit', 'org_id', 'unsubscribe_token', 'lead_hold', 'lead_hold_at', 'lead_released_at']) assert.ok(!(locked in p.patch), `${locked} is never set by a merge`);
  for (const k of Object.keys(p.patch)) assert.ok(k in FIELD_RULES, `the patch only names real card fields (${k})`);
  // An empty kept card ends up with everything the duplicate had that a merge may carry.
  const carried = Object.entries(FIELD_RULES).filter(([f, r]) => !['locked', 'keeper'].includes(r.how) && !['unsubscribed_at', 'first_name', 'last_name', 'extra_emails', 'tagged_contact_ids', 'assigned_agent_ids'].includes(f)).map(([f]) => f);
  const missing = carried.filter(f => !(f in p.patch));
  assert.deepEqual(missing, [], 'nothing on the duplicate is silently left behind');
}

// ═══ 11. The merge window: counts in plain words, and which card to keep ═══
assert.deepEqual(describeLinks({ 'crm_deal_emails.client_id': 12, 'crm_calls.client_id': 2, 'crm_call_log.contact_id': 1, 'crm_deals.client_id': 1, 'crm_notifications.entity_id': 9, 'crm_tasks.client_id': 0 }),
  [{ say: 'filed emails', n: 12 }, { say: 'calls', n: 3 }, { say: 'deals', n: 1 }], 'biggest first; the two call tables are one line; bell notifications are not worth a line');
assert.equal(linkTotal({ 'crm_deal_emails.client_id': 12, 'crm_notifications.entity_id': 9 }), 21);
assert.deepEqual(describeLinks(null), []);
{
  const a = { id: 'a', email: 'a@x.com', created_at: '2026-01-01T00:00:00Z' }, b = { id: 'b', created_at: '2025-01-01T00:00:00Z' };
  assert.equal(suggestKeeper([a, b], { a: 0, b: 40 }).id, 'b', 'the card with the history is the one to keep');
  assert.equal(suggestKeeper([b, a], { a: 3, b: 3 }).id, 'a', 'same history: the one with an email');
  assert.equal(suggestKeeper([{ id: 'n', created_at: '2026-06-01T00:00:00Z' }, { id: 'o', created_at: '2026-01-01T00:00:00Z' }], {}).id, 'o', 'otherwise the older card');
}

// ═══ 12. The preview in plain words ═══
{
  const keeper: Card = { id: 'K', first_name: 'Pat', last_name: 'Lee', phone: '(210) 555-0101', tags: ['Owner'], notes: 'kept', created_at: '2026-05-05T12:00:00Z', brokerage: 'KW' };
  const dup: Card = { id: 'D', first_name: 'Pat', last_name: 'Lee', email: 'pat@acme.com', phone: '(210) 555-0199', tags: ['Tenant'], notes: 'dup', created_at: '2026-01-02T12:00:00Z',
    address: '1 Main St', city: 'Boerne', state: 'TX', zip: '78006', unsubscribed_at: '2026-10-10T15:00:00Z', brokerage: 'Remax', last_touched_at: '2026-11-11T00:00:00Z', req_size_min: 1000 };
  const p = planMerge(keeper, dup, none);
  assert.deepEqual(describeChanges(keeper, p.patch), [
    { label: 'Email', from: '', to: 'pat@acme.com' },
    { label: 'Cell', from: '', to: '(210) 555-0199' },
    { label: 'Tags', from: 'Owner', to: 'Owner, Tenant' },
    { label: 'Address', from: '', to: '1 Main St · Boerne, TX · 78006' },
    { label: 'Space requirement', from: '', to: 'comes over from the duplicate' },
    { label: 'Unsubscribed', from: 'no', to: 'yes, since Oct 10, 2026' },
    { label: 'Notes', from: '', to: 'the duplicate\'s notes and the details that could not be combined are added' },
    { label: 'On file since', from: 'May 5, 2026', to: 'Jan 2, 2026' },
    { label: 'Other details', from: '', to: '1 more carried over (last contact date, tagged properties and the like)' },
  ]);
  assert.deepEqual(describeChanges(keeper, {}), []);
  assert.equal(countPhrase(1250, 'properties (as the owner)'), '1,250 properties (as the owner)');
  for (const l of CONTACT_LINKS.filter(x => x.say)) {
    const one = countPhrase(1, l.say!);
    assert.ok(!/(s|ie)$/.test(one.slice(2).split(/ \(| on | in /)[0]), `"${one}" reads as one thing`);
    assert.equal(countPhrase(2, l.say!), `2 ${l.say}`);
  }
  assert.deepEqual(['deals', 'timeline entries', 'tags in notes', 'deals (as an added contact)', 'opens and clicks', 'send-later emails'].map(x => countPhrase(1, x)),
    ['1 deal', '1 timeline entry', '1 tag in notes', '1 deal (as an added contact)', '1 open or click', '1 send-later email']);
  assert.deepEqual(describeChanges({ created_at: '2026-05-05T15:00:00Z' }, { created_at: '2026-05-05T14:00:00Z' }), [], 'two cards made on the same day: no "May 5 → May 5" line');
  assert.deepEqual(describeFolds([{ table: 'crm_campaign_enrollments' }, { table: 'crm_campaign_enrollments' }, { table: 'crm_need_matches' }]).map(f => f.n), [2, 1]);
  for (const r of CONTACT_LINKS.filter(x => x.how === 'fold' || x.how === 'text')) assert.ok(!describeFolds([{ table: r.t }])[0].say.includes(r.t), `a clash on ${r.t} is described in plain words`);
}

console.log('merge-contacts: ok');
