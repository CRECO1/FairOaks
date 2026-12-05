// The free "can this domain receive email" check, and the notes shown under an email box on a contact card.
// No network: a fake address book stands in for DNS. Run: npx tsx scripts/email-domain-check.test.ts
import assert from 'node:assert/strict';
import { checkDomains, deadDomainsOf, domainOfEmail, domainVerdict, type Resolver } from '../src/lib/email-domain-check';
import { contactEmailNote } from '../src/lib/contact-email-check';
import { emailWarning, emailProblem } from '../src/lib/esign-email-check';

const err = (code: string) => Object.assign(new Error(code), { code });
type Zone = { mx?: { exchange: string; priority: number }[] | string; a?: string[] | string; aaaa?: string[] | string; slowMs?: number };
let lookups: string[] = [];
function fake(zones: Record<string, Zone>): Resolver {
  const get = async <T,>(d: string, field: 'mx' | 'a' | 'aaaa'): Promise<T> => {
    lookups.push(`${field}:${d}`);
    const z = zones[d];
    if (!z) throw err('ENOTFOUND');                       // the name does not exist
    if (z.slowMs) await new Promise(r => setTimeout(r, z.slowMs));
    const v = z[field];
    if (v === undefined) throw err('ENODATA');            // the name exists, nothing of this kind
    if (typeof v === 'string') throw err(v);
    return v as T;
  };
  return { resolveMx: d => get(d, 'mx'), resolve4: d => get(d, 'a'), resolve6: d => get(d, 'aaaa') };
}
const GMAIL: Zone = { mx: [{ exchange: 'gmail-smtp-in.l.google.com', priority: 5 }] };

(async () => {
  // ═══ 1. One domain ═══
  const r = fake({
    'gmail.com': GMAIL,
    'acme.com': { mx: [{ exchange: 'mail.acme.com', priority: 10 }] },
    'website-only.com': { a: ['203.0.113.7'] },                       // no mail server published, but the domain has an address
    'v6-only.com': { aaaa: ['2001:db8::1'] },
    'parked.com': {},                                                 // exists, publishes nothing at all
    'no-mail.com': { mx: [{ exchange: '.', priority: 0 }], a: ['203.0.113.9'] },   // says outright that it takes no mail
    'empty-mx.com': { mx: [], a: ['203.0.113.8'] },
    'broken.com': { mx: 'ESERVFAIL' },
    'half-broken.com': { a: 'ETIMEOUT' },
  });
  assert.equal(await domainVerdict('acme.com', r), 'ok');
  assert.equal(await domainVerdict(' ACME.com. ', r), 'ok', 'capitals, spaces and a trailing dot are tidied');
  assert.equal(await domainVerdict('website-only.com', r), 'ok', 'no mail server but an address: mail can still be delivered, so not dead');
  assert.equal(await domainVerdict('v6-only.com', r), 'ok');
  assert.equal(await domainVerdict('empty-mx.com', r), 'ok');
  assert.equal(await domainVerdict('gone-forever.com', r), 'dead', 'the domain does not exist');
  assert.equal(await domainVerdict('parked.com', r), 'dead', 'exists but has no mail server and no address');
  assert.equal(await domainVerdict('no-mail.com', r), 'dead', 'a null mail server is a plain "we take no mail"');
  assert.equal(await domainVerdict('broken.com', r), 'unknown', 'a server error is never read as dead');
  assert.equal(await domainVerdict('half-broken.com', r), 'unknown', 'one unanswered lookup is enough to stay unsure');
  assert.equal(await domainVerdict('not a domain', r), 'unknown', 'a malformed address is the format check\'s business');
  assert.equal(await domainVerdict('localhost', r), 'unknown');
  assert.equal(domainOfEmail(' Jane@Acme.COM '), 'acme.com');
  assert.equal(domainOfEmail('no-at-sign'), '');
  assert.equal(domainOfEmail(null), '');

  // ═══ 2. A batch ═══
  lookups = [];
  const v = await checkDomains(['acme.com', 'ACME.com', 'gone-forever.com', 'yahoo.com', 'broken.com', ''], { resolver: r, skip: new Set(['yahoo.com']) });
  assert.deepEqual(Object.fromEntries(v), { 'acme.com': 'ok', 'gone-forever.com': 'dead', 'yahoo.com': 'ok', 'broken.com': 'unknown' });
  assert.ok(!lookups.some(l => l.endsWith(':yahoo.com')), 'a known free-mail domain is never looked up');
  assert.equal(lookups.filter(l => l === 'mx:acme.com').length, 1, 'each domain is asked about once');
  assert.deepEqual([...await deadDomainsOf(['a@acme.com', 'b@gone-forever.com', 'c@GONE-forever.com', null, 'junk'], { resolver: r })], ['gone-forever.com']);

  // Our own lookups are down (even gmail.com does not resolve): nobody is called dead.
  const down = fake({});
  const v2 = await checkDomains(['acme.com', 'gone-forever.com'], { resolver: down });
  assert.deepEqual(Object.fromEntries(v2), { 'acme.com': 'unknown', 'gone-forever.com': 'unknown' });
  assert.equal((await deadDomainsOf(['x@gone-forever.com'], { resolver: down })).size, 0);

  // A slow domain is "unknown", not dead, and does not hold up the others.
  const slow = fake({ 'gmail.com': GMAIL, 'slow.com': { mx: [{ exchange: 'm.slow.com', priority: 1 }], slowMs: 400 }, 'acme.com': { mx: [{ exchange: 'mail.acme.com', priority: 10 }] } });
  const v3 = await checkDomains(['slow.com', 'acme.com', 'gone.com'], { resolver: slow, perDomainMs: 60 });
  assert.deepEqual(Object.fromEntries(v3), { 'slow.com': 'unknown', 'acme.com': 'ok', 'gone.com': 'dead' });
  // The whole batch has a time limit too: what is not answered in time stays "unknown".
  const v4 = await checkDomains(['slow.com', 'gone.com'], { resolver: slow, perDomainMs: 1000, budgetMs: 120, concurrency: 1 });
  assert.deepEqual(Object.fromEntries(v4), { 'slow.com': 'unknown', 'gone.com': 'unknown' });
  assert.equal((await checkDomains([], { resolver: r })).size, 0);

  // ═══ 3. The note under an email box on a contact card ═══
  assert.equal(contactEmailNote(''), null);
  assert.equal(contactEmailNote('jane@acme.com'), null);
  assert.equal(contactEmailNote('jane@acme.com', 'ok'), null);
  assert.equal(contactEmailNote('jane@acme.com', 'unknown'), null, 'an unsure domain check says nothing');
  assert.deepEqual(contactEmailNote('jane@acme'), { level: 'problem', text: 'That doesn’t look like an email address' });
  assert.equal(contactEmailNote('a@b.com, c@d.com')!.level, 'problem');
  assert.deepEqual(contactEmailNote('Jane@gmial.com'), { level: 'warning', text: 'Did you mean jane@gmail.com?', suggestion: 'jane@gmail.com' });
  assert.match(contactEmailNote('jane@acme.con')!.text, /looks like a typo for “\.com”/);
  assert.equal(contactEmailNote('test@acme.com')!.text, 'This looks like a placeholder, not a real address.');
  assert.equal(contactEmailNote('noreply@acme.com')!.text, 'A no-reply address will not reach a person.');
  assert.match(contactEmailNote('jane@acmee-realty.com', 'dead')!.text, /“acmee-realty\.com” does not look able to receive email/);
  assert.equal(contactEmailNote('jane@gmial.com', 'dead')!.suggestion, 'jane@gmail.com', 'the typo suggestion comes before the domain note');

  // The e-sign screen's own wording is unchanged by sharing the rules.
  assert.equal(emailWarning('signer@gmial.com'), 'Did you mean signer@gmail.com?');
  assert.equal(emailWarning('noreply@acme.com'), 'A no-reply address can’t sign anything');
  assert.equal(emailWarning('x@example.com'), 'This looks like a placeholder address — a real signer would never receive it');
  assert.equal(emailWarning('test@acme.com'), 'This looks like a placeholder name before the @');
  assert.equal(emailWarning('a@acme.con'), 'The ending “.con” looks like a typo for “.com”');
  assert.equal(emailWarning('jane@acme.com'), null);
  assert.equal(emailWarning('not an email'), null);
  assert.equal(emailProblem('not an email'), 'One address only — no spaces, commas or semicolons');

  console.log('email-domain-check: ok');
})().catch(e => { console.error(e); process.exit(1); });
