// Recovering a missing street address from a broker blast. Run: npx tsx scripts/address-recover.test.ts
import assert from 'node:assert/strict';
import { addressFromContactLinks, cleanAddress, mailtoSubjects, recoveryNote } from '../src/lib/broker-ingest/address-recover';

const link = (subject: string) => `<a href="mailto:a@streamrealty.com?subject=${encodeURIComponent(subject)}">Email</a>`;

// Reading the agents' contact links
assert.deepEqual(mailtoSubjects(link('4520 - 4522 Prologis Macro Drive')), ['4520 - 4522 Prologis Macro Drive']);
assert.deepEqual(mailtoSubjects(`<a href="mailto:a@b.com?subject=Hello%20there+friend&amp;cc=x">x</a>`), ['Hello there friend']);
assert.deepEqual(mailtoSubjects('<a href="mailto:a@b.com">no subject</a>'), []);
assert.deepEqual(mailtoSubjects('<a href="mailto:a@b.com?subject=%E0%A4%A">bad escape</a>'), [], 'a malformed escape is skipped, not thrown');
assert.deepEqual(mailtoSubjects(undefined), []);

// A subject that IS the address is taken, tidied
assert.equal(addressFromContactLinks(link('4520 - 4522 Prologis Macro Drive')), '4520-4522 Prologis Macro Drive');
assert.equal(addressFromContactLinks(link('8023 Vantage Dr')), '8023 Vantage Dr');
assert.equal(addressFromContactLinks(link('4311 Director Drive.')), '4311 Director Drive');
// The most repeated address wins when the agents disagree
assert.equal(addressFromContactLinks(link('8023 Vantage Dr') + link('8023 Vantage Dr') + link('99 Other St')), '8023 Vantage Dr');

// Routes keep their number and direction
assert.equal(addressFromContactLinks(link('2897 NE Loop 410')), '2897 NE Loop 410');
assert.equal(addressFromContactLinks(link('4334 N. Loop 1604 W')), '4334 N. Loop 1604 W');
assert.equal(addressFromContactLinks(link('8491 US Hwy 87 East')), '8491 US Hwy 87 East');
assert.equal(addressFromContactLinks(link('111 Westoak Rd.') + link('O')), '111 Westoak Rd');
// Two different addresses and no clear winner: no answer, the flyer decides
assert.equal(addressFromContactLinks(link('2711 SE Loop 410') + link('2771 SE Loop 410')), null);

assert.equal(addressFromContactLinks(link('4520 - 4522 Prologis Macro Drive') + link('4520 - 4522 Prologis Marco Drive')), '4520-4522 Prologis Macro Drive', 'a spelling slip is still one address');

// Not an address, or not THE listing's address
assert.equal(addressFromContactLinks(link('Inquiry about the warehouse')), null, 'no street at all');
assert.equal(addressFromContactLinks(link('RE: question about the land tract near 410 Access Rd please call me')), null, 'a street named inside a sentence');
assert.equal(addressFromContactLinks(link('100 NE Loop 410')), null, 'the brokerage office is never the listing');
assert.equal(addressFromContactLinks(link('153 Treeline Park')), null, 'DH office');
assert.equal(addressFromContactLinks(undefined), null);
assert.equal(addressFromContactLinks('<p>nothing here</p>'), null);

// Tidying
assert.equal(cleanAddress('  400   Ramsey  Place, '), '400 Ramsey Place');
assert.equal(cleanAddress('10 – 12 Main St.'), '10-12 Main St');

// The note an agent sees
assert.match(recoveryNote({ address: '1 A St', city: null, zip: null, via: 'contact-link' }), /contact link — verify/);
assert.match(recoveryNote({ address: '1 A St', city: null, zip: null, via: 'flyer-image' }), /flyer image — verify/);

console.log('address-recover: all checks pass');
