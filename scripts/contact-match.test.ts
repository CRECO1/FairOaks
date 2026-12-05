// "Is this already on file?": the rules behind the Merge duplicates window, Add contact, the import and the contact
// picker. Run: npx tsx scripts/contact-match.test.ts
import assert from 'node:assert/strict';
import { buildMatchIndex, addToMatchIndex, companyKey, emailsOf, findMatches, groupDuplicates, isStrong, matchKeys, nameKey, pairKey, phonesOf, type MatchContact } from '../src/lib/contact-match';

type C = MatchContact & { id: string };
const c = (id: string, o: Partial<MatchContact> = {}): C => ({ id, first_name: '', last_name: '', email: null, phone: '', cell_phone: '', business_name: '', brokerage: '', zip: '', ...o });

// ═══ 1. Tidying each field ═══
assert.deepEqual(emailsOf({ email: ' Jane@ACME.com, ', extra_emails: ['jane@acme.com', 'J2@acme.com', 'not an email'] }), ['jane@acme.com', 'j2@acme.com']);
assert.deepEqual(emailsOf({ email: null, extra_emails: null }), []);
assert.equal(nameKey({ first_name: 'John', last_name: "O'Neil" }), 'john|oneil');
assert.equal(nameKey({ first_name: 'John', last_name: '' }), '', 'a first name alone is not enough to match on');
assert.equal(nameKey({ first_name: 'Al', last_name: 'Li' }), '', 'four letters in all is too little to match on');
assert.equal(nameKey({ first_name: 'Not', last_name: 'Available' }), '', 'a placeholder name never matches');
assert.equal(nameKey({ first_name: 'Unknown', last_name: 'Owner' }), '');
assert.equal(companyKey({ business_name: 'ABC Holdings, L.L.C.' }), 'abcholdings');
assert.equal(companyKey({ business_name: 'ABC Holdings LLC' }), companyKey({ business_name: 'The ABC Holdings, Inc.' }));
assert.equal(companyKey({ business_name: 'Smith & Jones LP' }), 'smithandjones');
assert.equal(companyKey({ business_name: '', brokerage: 'CBRE Inc' }), 'cbre', 'the brokerage stands in when there is no company');
assert.equal(companyKey({ business_name: 'A B LLC' }), '', 'too short to match on');
assert.equal(companyKey({ business_name: 'Company LLC' }), 'company', 'a name is never emptied by dropping its ending');
assert.equal(companyKey({ business_name: 'Co-op Bank' }), 'coopbank', '"co" is only dropped from the end');
assert.deepEqual(phonesOf({ phone: '(210) 555-1234', cell_phone: '+1 210.555.1234' }), ['2105551234']);
assert.deepEqual(phonesOf({ phone: '555-1234', cell_phone: 'ext 12' }), [], 'only whole ten-digit numbers count');

// ═══ 2. What matches, and how strongly ═══
const onFile: C[] = [
  c('jane', { first_name: 'Jane', last_name: 'Smith', email: 'jane@acme.com', phone: '(210) 555-1234', business_name: 'Acme Realty, LLC' }),
  c('bob', { first_name: 'Bob', last_name: 'Jones', phone: '(210) 555-1234', business_name: 'Acme Realty, LLC' }),            // same office line as Jane
  c('co1', { business_name: 'Oak Hollow Partners LP', zip: '78015' }),
  c('jane2', { first_name: 'Jane', last_name: 'Smith', business_name: 'Different Firm' }),
];
const idx = buildMatchIndex(onFile);
const kinds = (cand: MatchContact) => findMatches(cand, idx).map(m => `${m.contact.id}:${m.kind}`);

assert.deepEqual(kinds({ first_name: 'J', last_name: '', email: 'JANE@acme.com' }), ['jane:email'], 'an email match needs nothing else');
assert.deepEqual(kinds({ first_name: 'Someone', last_name: 'Else', extra_emails: ['jane@acme.com'] }), ['jane:email'], 'a second email on the card counts');
assert.deepEqual(kinds({ first_name: 'New', last_name: 'Person', phone: '210-555-1234' }), [], 'a shared office line alone is NOT a match');
assert.deepEqual(kinds({ first_name: 'Bob', last_name: 'Jones', cell_phone: '2105551234' }), ['bob:name+phone']);
assert.deepEqual(kinds({ first_name: 'jane', last_name: 'SMITH', business_name: 'ACME REALTY' }), ['jane:name+company', 'jane2:name'], 'company matches without its LLC; the other Jane Smith is only a possible match');
assert.deepEqual(kinds({ first_name: 'Jane', last_name: 'Smith' }), ['jane:name', 'jane2:name']);
assert.deepEqual(kinds({ business_name: 'Oak Hollow Partners, L.P.', zip: '78015-1234' }), ['co1:company']);
assert.equal(findMatches({ business_name: 'Oak Hollow Partners', zip: '78015' }, idx)[0].sameZip, true);
assert.equal(findMatches({ business_name: 'Oak Hollow Partners', zip: '78006' }, idx)[0].sameZip, false);
assert.deepEqual(kinds({ first_name: 'Pat', last_name: 'Lee', business_name: 'Oak Hollow Partners LP' }), [], 'a named person is not a duplicate of the company card');
assert.deepEqual(kinds({ id: 'jane', first_name: 'Jane', last_name: 'Smith', email: 'jane@acme.com' }), ['jane2:name'], 'a card never matches itself (editing an existing contact)');
assert.ok(isStrong('email') && isStrong('name+phone') && isStrong('name+company') && !isStrong('company') && !isStrong('name'));
assert.ok(findMatches({ first_name: 'Jane', last_name: 'Smith', email: 'jane@acme.com', business_name: 'Acme Realty' }, idx)[0].kind === 'email', 'the strongest reason is the one reported');
assert.ok(!matchKeys({ first_name: 'Jane', last_name: 'Smith', phone: '(210) 555-1234' }).some(k => k.key === 'p:2105551234'), 'there is no phone-only key at all');

// Rows of one import are checked against each other too.
const idx2 = buildMatchIndex<C>([]);
assert.equal(findMatches({ first_name: 'Ann', last_name: 'Baker', business_name: 'Baker Co' }, idx2).length, 0);
addToMatchIndex(idx2, c('row1', { first_name: 'Ann', last_name: 'Baker', business_name: 'Baker Co' }));
assert.equal(findMatches({ first_name: 'Ann', last_name: 'Baker', business_name: 'Baker Company' }, idx2)[0].kind, 'name+company');

// ═══ 3. Groups for the Merge duplicates window ═══
const book: C[] = [
  c('a', { first_name: 'Maria', last_name: 'Lopez', email: 'maria@x.com' }),
  c('b', { first_name: 'M', last_name: '', email: 'maria@x.com', business_name: 'Lopez Group', phone: '(830) 555-0000' }),
  c('d', { first_name: 'Maria', last_name: 'Lopez', business_name: 'Lopez Group LLC', extra_emails: ['maria@x.com'] }),
  c('e', { first_name: 'Tom', last_name: 'Reed', phone: '(210) 817-0000' }),
  c('f', { first_name: 'Sue', last_name: 'Park', phone: '(210) 817-0000' }),                      // same office line, different people
  c('g', { first_name: 'Dan', last_name: 'Wells', business_name: 'Wells Co' }),
  c('h', { first_name: 'Dan', last_name: 'Wells', business_name: 'Other Firm' }),
  c('i', { business_name: 'Hill Country Land LLC', zip: '78006' }),
  c('j', { business_name: 'Hill Country Land, L.L.C.', zip: '78006' }),
  c('k', { first_name: 'Not', last_name: 'Available' }),
  c('l', { first_name: 'Not', last_name: 'Available' }),
];
const groups = groupDuplicates(book);
const ids = (g: { members: C[] }) => g.members.map(m => m.id).sort().join('');
assert.deepEqual(groups.map(g => `${ids(g)}:${g.kind}:${g.strong ? 'strong' : 'weak'}`), ['abd:email:strong', 'ij:company:weak', 'gh:name:weak']);
assert.equal(groups[0].key, 'a,b,d', 'the key is the sorted ids');
assert.ok(!groups.some(g => ids(g).includes('e') || ids(g).includes('f')), 'two people on one office line are never grouped');
assert.ok(!groups.some(g => ids(g).includes('k')), 'placeholder names are never grouped');
// "a" and "d" also share a name, but the email group already holds both, so no second group for the same cards.
assert.equal(groups.filter(g => ids(g).includes('a')).length, 1);

// A person said these two are different people: they stop being offered.
assert.deepEqual(groupDuplicates(book, new Set([pairKey('h', 'g')])).map(ids), ['abd', 'ij']);
// ... and a strong pair marked "not duplicates" is split out of its group while the rest stay together.
const split = groupDuplicates(book, new Set([pairKey('a', 'b'), pairKey('b', 'd')]));
assert.deepEqual(split.map(ids), ['ad', 'ij', 'gh']);
assert.equal(pairKey('z', 'a'), 'a|z');

// A value shared by dozens of cards (a big firm's company-only cards) is not a duplicate signal.
const many = Array.from({ length: 45 }, (_, n) => c(`m${n}`, { business_name: 'Big National Bank' }));
assert.equal(groupDuplicates(many).length, 0);

// Words standing in for a name or a company ("Not available", "Brochure request" from the website form) are not a match.
assert.equal(companyKey({ business_name: 'Not Available' }), '');
assert.equal(companyKey({ business_name: 'Brochure request' }), '');
assert.equal(companyKey({ business_name: 'Available Space Co' }), 'availablespace', 'a real company with one of those words in it still counts');
assert.equal(nameKey({ first_name: 'Brochure', last_name: 'Request' }), '');
assert.equal(groupDuplicates([c('p1', { business_name: 'Not available' }), c('p2', { business_name: 'NOT AVAILABLE' }), c('p3', { first_name: 'Brochure', last_name: 'Request' }), c('p4', { first_name: 'Brochure', last_name: 'Request' })]).length, 0);

console.log('contact-match: ok');
