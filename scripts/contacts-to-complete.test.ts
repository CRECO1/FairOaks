// "Contacts to complete": which cards are listed, in what order, and which are left to their own chips.
// Run: npx tsx scripts/contacts-to-complete.test.ts
import assert from 'node:assert/strict';
import { BULK_SOURCE_MIN, copilotQuestion, hasPersonName, missingOn, rankToComplete, type CompleteContact, type CompleteContext } from '../src/lib/contacts-to-complete';

const NOW = Date.parse('2026-12-04T18:00:00Z');
const daysAgo = (n: number) => new Date(NOW - n * 86_400_000).toISOString();
const ctx = (o: Partial<CompleteContext> = {}): CompleteContext => ({ ownerOf: new Map(), onDeal: new Map(), skipped: new Set(), now: NOW, ...o });
const c = (id: string, o: Partial<CompleteContact> = {}): CompleteContact => ({ id, first_name: 'Pat', last_name: 'Lee', created_at: daysAgo(400), ...o });

// ═══ 1. What is missing ═══
assert.deepEqual(missingOn(c('a', { email: 'a@b.com', phone: '(210) 555-0101' })), []);
assert.deepEqual(missingOn(c('a', { email: 'a@b.com' })), ['phone']);
assert.deepEqual(missingOn(c('a', { extra_emails: ['second@b.com'], phone: 'ext 4' })), ['phone'], 'a second email counts; "ext 4" is not a phone');
assert.deepEqual(missingOn({ id: 'a', business_name: 'Acme LLC' }), ['email', 'phone', 'name']);
assert.ok(!hasPersonName({ id: 'a', first_name: 'Not', last_name: 'Available' }) && !hasPersonName({ id: 'a', first_name: 'Brochure', last_name: 'Request' }) && hasPersonName({ id: 'a', first_name: '', last_name: 'Lee' }));

// ═══ 2. Who is listed, and in what order ═══
const countyOwners = Array.from({ length: BULK_SOURCE_MIN + 5 }, (_, n) => c(`county${n}`, { first_name: '', last_name: '', business_name: `Owner ${n} LLC`, lead_source: 'County Appraisal', address: '1 Main St', zip: '78006' }));
const brokerCards = Array.from({ length: BULK_SOURCE_MIN }, (_, n) => c(`broker${n}`, { first_name: '', last_name: '', business_name: `Firm ${n}`, lead_source: 'Property DB (broker)' }));
const book: CompleteContact[] = [
  c('complete', { email: 'a@b.com', phone: '2105550101' }),
  c('old-phone-only', { phone: '2105550102' }),
  c('touched', { email: 'c@d.com', last_touched_at: daysAgo(30) }),
  c('new-by-hand', { phone: '2105550103', created_at: daysAgo(3), lead_source: 'Phone (voice bot)' }),
  c('new-nothing', { created_at: daysAgo(10) }),
  c('on-deal', { email: 'e@f.com' }),
  c('skipped', { phone: '2105550104', created_at: daysAgo(1) }),
  ...countyOwners,
  ...brokerCards,
];
const r = rankToComplete(book, ctx({
  ownerOf: new Map([['county3', ['8000 Fair Oaks Pkwy']]]),
  onDeal: new Map([['on-deal', 'Tenant Lease · Active'], ['complete', 'Buyer Purchase · LOI']]),
  skipped: new Set(['skipped']),
}));
assert.deepEqual(r.rows.map(x => x.contact.id), ['county3', 'on-deal', 'new-nothing', 'new-by-hand', 'touched', 'old-phone-only']);
assert.deepEqual(r.rows.map(x => x.tier), [1, 2, 3, 3, 4, 5]);
assert.match(r.rows[0].why, /^Owner of 8000 Fair Oaks Pkwy\. People have asked about it/);
assert.equal(r.rows[1].why, 'On a deal: Tenant Lease · Active');
assert.equal(r.rows[2].why, 'Added 10 days ago');
assert.equal(r.rows[4].why, 'Last contact Nov 2026');
assert.equal(r.rows[5].why, 'Has a phone number, no email');
assert.deepEqual(r.rows[2].missing, ['email', 'phone'], 'inside a group, a card with nothing comes before a card missing one thing');
assert.ok(!r.rows.some(x => x.contact.id === 'complete'), 'a card that can be reached both ways is never listed, deal or not');
assert.ok(!r.rows.some(x => x.contact.id === 'skipped'), 'a skipped card stays off the list');
assert.deepEqual(r.leftOut, { mailOnly: BULK_SOURCE_MIN + 4, nothing: BULK_SOURCE_MIN }, 'whole lists with nothing on them are counted, not listed (one county owner is listed: it owns a property people asked about)');

// A list card that someone has since worked on is no longer "just a list card".
const worked = rankToComplete([...countyOwners.slice(0, BULK_SOURCE_MIN), c('county-called', { first_name: '', last_name: '', business_name: 'Called LLC', lead_source: 'County Appraisal', last_touched_at: daysAgo(5) })], ctx());
assert.deepEqual(worked.rows.map(x => x.contact.id), ['county-called']);
// A list loaded last week is still a list, even though it is new.
const fresh = Array.from({ length: BULK_SOURCE_MIN }, (_, n) => c(`fresh${n}`, { lead_source: 'Developer List', created_at: daysAgo(2) }));
assert.equal(rankToComplete(fresh, ctx()).rows.length, 0, 'a bulk list is not "added by hand", however new');
assert.equal(rankToComplete(fresh.slice(0, 3), ctx()).rows.length, 3, 'three cards with the same source are not a list');
// A list card with ONE way to reach it is worth completing.
assert.deepEqual(rankToComplete([...fresh, c('fresh-phone', { lead_source: 'Developer List', created_at: daysAgo(200), phone: '2105550109' })], ctx()).rows.map(x => [x.contact.id, x.tier]), [['fresh-phone', 5]]);
// An old card with nothing on it that was added by hand (not part of a list) is still listed: someone meant to fill it in.
assert.deepEqual(rankToComplete([c('old-nothing')], ctx()).rows.map(x => [x.contact.id, x.tier, x.why]), [['old-nothing', 5, 'No email or phone on the card']]);
// An owner with an email is not an owner gap.
assert.equal(rankToComplete([c('o', { email: 'o@x.com' })], ctx({ ownerOf: new Map([['o', ['1 Main']]]) })).rows[0].tier, 5);
assert.deepEqual(rankToComplete([], ctx()), { rows: [], leftOut: { mailOnly: 0, nothing: 0 } });

// ═══ 3. The prepared Copilot question ═══
assert.equal(copilotQuestion({ id: 'a', first_name: '', last_name: '', business_name: 'Acme Holdings LLC', address: '1 Main St', city: 'Boerne', state: 'TX' }),
  'Find a phone number and an email address for Acme Holdings LLC (1 Main St, Boerne, TX). Check the Texas state records and public sources, tell me where each detail came from, and do not change the card: I will add what looks right.');
assert.match(copilotQuestion({ id: 'a', first_name: 'Pat', last_name: 'Lee', business_name: 'Acme', phone: '2105550101' }), /^Find an email address for Pat Lee at Acme\./);
assert.match(copilotQuestion({ id: 'a', first_name: 'Not', last_name: 'Available', email: 'x@y.com' }), /^Find a phone number for this contact\./);

console.log('contacts-to-complete: ok');
