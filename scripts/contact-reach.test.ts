// How a contact can be reached ("mail only" as its own group), and the campaign figures: held back, bounced.
// Run: npx tsx scripts/contact-reach.test.ts
import assert from 'node:assert/strict';
import { hasEmail, hasMailingAddress, hasPhone, reachCounts, reachOf } from '../src/lib/contact-reach';
import { bounceTone, deliveryCounts, EMAIL_OK_TAG, HELD_PREFIX, heldBackNow, heldMessage, holdReasonOf, isHeldBack } from '../src/lib/campaign-delivery';

// ═══ 1. Reach ═══
assert.equal(reachOf({ email: 'a@b.com', phone: '(210) 555-1234' }), 'both');
assert.equal(reachOf({ email: 'a@b.com', phone: '' }), 'email');
assert.equal(reachOf({ email: '', extra_emails: ['second@b.com'] }), 'email', 'a second email on the card counts');
assert.equal(reachOf({ email: null, cell_phone: '210.555.1234' }), 'phone');
assert.equal(reachOf({ email: '', phone: '', address: 'PO Box 12', zip: '78015' }), 'mail', 'a county owner card: street and zip, no city');
assert.equal(reachOf({ address: '1 Main St', city: 'Boerne' }), 'mail');
assert.equal(reachOf({ address: '1 Main St' }), 'none', 'a street line alone cannot be posted to');
assert.equal(reachOf({ city: 'Boerne', zip: '78006' }), 'none', 'a city and zip with no street cannot be posted to');
assert.equal(reachOf({}), 'none');
assert.equal(reachOf({ email: '   ', phone: ' ', cell_phone: null }), 'none', 'blank strings are nothing');
assert.equal(reachOf({ email: 'not-an-email', phone: 'ext 4' }), 'none', 'text that is not an address or a number does not count');
assert.ok(hasEmail({ email: 'A@B.com' }) && !hasEmail({ email: 'nope' }) && !hasEmail({ extra_emails: null }));
assert.ok(hasPhone({ phone: '555-1234' }) && !hasPhone({ phone: '12' }));
assert.ok(hasMailingAddress({ address: '1 Main', zip: '78006' }) && !hasMailingAddress({ address: ' ', zip: '78006' }));
assert.deepEqual(
  reachCounts([{ email: 'a@b.com', phone: '2105551234' }, { email: 'a@b.com' }, { phone: '2105551234' }, { address: 'PO Box 1', zip: '78006' }, { address: 'PO Box 2', zip: '78006' }, {}]),
  { both: 1, email: 1, phone: 1, mail: 2, none: 1 },
);

// ═══ 2. Held back ═══
assert.equal(heldMessage('guessed-pattern'), 'Held to protect deliverability: unverified address (guessed-style)', 'the wording already on file since October is unchanged');
assert.equal(heldMessage('bounced-domain'), 'Held to protect deliverability: unverified address (domain has bounced before)');
assert.equal(heldMessage('dead-domain', 'acme.con'), 'Held to protect deliverability: the domain cannot receive email (acme.con)');
for (const r of ['guessed-pattern', 'bounced-domain', 'dead-domain'] as const) {
  assert.ok(heldMessage(r, 'x.com').startsWith(HELD_PREFIX));
  assert.equal(holdReasonOf(heldMessage(r, 'x.com')), r, 'every reason reads back as itself');
  assert.ok(isHeldBack({ status: 'skipped', error_message: heldMessage(r, 'x.com') }));
}
assert.equal(holdReasonOf('No email address'), null);
assert.equal(holdReasonOf(null), null);
assert.ok(!isHeldBack({ status: 'skipped', error_message: 'No email address' }), 'another kind of skip is not "held back"');
assert.ok(!isHeldBack({ status: 'skipped', error_message: 'Already sent monthly campaign to this recipient on 2026-11-01 — inside the 25-day cadence window' }));
assert.ok(!isHeldBack({ status: 'sent', error_message: heldMessage('guessed-pattern') }), 'only a skipped send can be a hold');
assert.ok(!isHeldBack({ status: 'failed', error_message: null }));
assert.equal(EMAIL_OK_TAG, 'Email OK');

// Newest first. Ann was held, then mailed after a release: not held now. Bob is held now. Cy was skipped for another reason.
const sends = [
  { client_id: 'ann', status: 'sent', error_message: null, type: 'email' },
  { client_id: 'bob', status: 'skipped', error_message: heldMessage('bounced-domain'), type: 'email' },
  { client_id: 'ann', status: 'skipped', error_message: heldMessage('guessed-pattern'), type: 'email' },
  { client_id: 'cy', status: 'skipped', error_message: 'No email address', type: 'email' },
  { client_id: 'dee', status: 'sent', error_message: null, type: 'email' },
  { client_id: 'eve', status: 'failed', error_message: 'rejected', type: 'email' },
  { client_id: 'bob', status: 'skipped', error_message: heldMessage('bounced-domain'), type: 'email' },   // held on an earlier round too: counted once
];
assert.deepEqual(heldBackNow(sends).map(s => s.client_id), ['bob']);

// ═══ 3. Sent, bounced, held back ═══
assert.deepEqual(deliveryCounts(sends, ['dee']), { sent: 2, bounced: 1, bounceRate: 50, held: 1 });
assert.deepEqual(deliveryCounts(sends, ['dee', 'dee']), { sent: 2, bounced: 1, bounceRate: 50, held: 1 }, 'a person who bounced twice is one person');
assert.deepEqual(deliveryCounts([], []), { sent: 0, bounced: 0, bounceRate: null, held: 0 }, 'no rate until something has been sent');
assert.deepEqual(deliveryCounts([{ client_id: 'a', status: 'sent', type: 'sms' }], []), { sent: 0, bounced: 0, bounceRate: null, held: 0 }, 'a text is not an email sent');
const hundred = Array.from({ length: 119 }, (_, i) => ({ client_id: `p${i}`, status: 'sent', type: 'email' }));
assert.equal(deliveryCounts(hundred, ['p1', 'p2', 'p3', 'p4', 'p5']).bounceRate, 4, '5 of 119 is 4%');
assert.deepEqual([null, 0, 3, 4, 7, 8, 24].map(bounceTone), ['ok', 'ok', 'ok', 'watch', 'watch', 'bad', 'bad'], 'the sender itself pauses a campaign at 8%');

console.log('contact-reach: ok');
