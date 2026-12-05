// The repeat warning: "this person already got nearly this email from you in the last day".
// Run: npx tsx scripts/repeat-check.test.ts
import assert from 'node:assert/strict';
import { gmailSignatureBlock } from '../src/lib/agent-signature';
import {
  addrTokens, isDuplicateSend, likeness, repeatCheck, repeatSentence, repeatWhen, sameWording, typedPlain, typedText,
  REPEAT_LIKENESS, SHORT_WORDS, type SentRow,
} from '../src/lib/send-threading';

const NOW = Date.parse('2026-11-25T00:13:00Z'); // 6:13 PM Central, Nov 24
const minsAgo = (n: number) => new Date(NOW - n * 60_000).toISOString();
const SIG = gmailSignatureBlock('<b>Pat Sender</b><br>Broker, Example Realty<br>(210) 555-0100<br>123 Main Street, Suite 4, San Antonio, TX 78200<br>www.example.com');
const quote = (when: string, text: string) => `<br><br><div class="gmail_quote"><div>On ${when}, Dana Client &lt;dana@client.com&gt; wrote:</div><blockquote style="margin:0 0 0 .8ex;border-left:1px solid #ccc;padding-left:1ex">${text}</blockquote></div>`;
const email = (typed: string, opts: { quote?: string; note?: string } = {}) => `${opts.note ?? ''}${typed}${opts.quote ?? ''}${SIG}`;
const plain = (html: string) => html.replace(/<br[^>]*>/gi, '\n').replace(/<\/(p|div|li)>/gi, '\n').replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/[ \t]+/g, ' ').trim();
const row = (id: string, to: string, subject: string, html: string, minutes: number, extra: Partial<SentRow> = {}): SentRow =>
  ({ id, to_email: to, subject, body: plain(html).slice(0, 4000), body_html: html, email_at: minsAgo(minutes), ...extra });

// A long check-in email, and the same email after one paragraph was reworded (the two versions of one draft).
const para = (n: number) => `<p>Section ${n}. The portal now covers service plans, visit schedules, route sheets, photo notes, invoices, card payments and the customer login for item ${n}, and each part was tested on a phone and on a desk before it went live last week.</p>`;
const LONG_A = `<p>Hi Derek, Nathan and Joe,</p>${Array.from({ length: 14 }, (_, n) => para(n + 1)).join('')}<p>Built beyond the proposal: pool services, service plans and visit schedules.</p><p>Thanks,</p>`;
const LONG_B = LONG_A.replace('<p>Built beyond the proposal: pool services, service plans and visit schedules.</p>', '<p>Built beyond the proposal (not in the signed agreement): everything below was added at no charge, and I can walk you through each piece on a call this week.</p>');
const OTHER_LONG = `<p>Hi Derek,</p>${Array.from({ length: 14 }, (_, n) => `<p>Lease item ${n + 1}: the landlord countered on rent, term, improvement allowance and the renewal option, and wants an answer about parking, signage and the after-hours air conditioning charge before Friday.</p>`).join('')}`;

// ═══ 1. What counts as "typed" ═══
{
  const t = typedText(email('<p>Hello there, here is the plan.</p>'));
  assert.equal(t.typed, 'hello there, here is the plan.');
  assert.equal(t.quoted, '');
  assert.ok(!/broker|555-0100|main street/.test(t.typed), 'the signature is not part of what was typed');

  const r = typedText(email('<p>Sounds good.</p>', { quote: quote('Tue, Nov 24, 2026 at 3:02 PM', 'Can we meet Thursday at ten?') }));
  assert.equal(r.typed, 'sounds good.');
  assert.match(r.quoted, /^on tue, nov 24, 2026 at 3:02 pm, dana client <dana@client\.com> wrote: can we meet thursday at ten\?$/);
  assert.ok(!/broker/.test(r.quoted), 'our own signature after the quote is not part of the quoted message');

  // A quoted message that carries the OTHER person's signature does not cut our text short.
  const theirs = quote('Mon', `Thanks.<div class="gmail_signature">Dana Client, Tenant Rep</div>`);
  assert.equal(typedText(email('<p>Will do, see you then and I will bring the keys along.</p>', { quote: theirs })).typed, 'will do, see you then and i will bring the keys along.');

  // Apple Mail / Thunderbird style quote, and a plain-text "On … wrote:" line.
  assert.equal(typedText('<div>Yes please.</div><blockquote type="cite">earlier words</blockquote>').typed, 'yes please.');
  assert.deepEqual(typedPlain('Yes please.\n\nOn Tue, Nov 24, 2026, Dana Client <dana@client.com> wrote:\n> earlier words'), { typed: 'yes please.', quoted: 'on tue, nov 24, 2026, dana client <dana@client.com> wrote: > earlier words' });
  assert.deepEqual(typedPlain('Mentioned once on the call that she wrote: nothing yet.'), { typed: 'mentioned once on the call that she wrote: nothing yet.', quoted: '' }, 'the words "wrote:" inside a sentence are not a quote line');

  // The "Sent to …" line on each separate copy is not typed text.
  const note = '<div style="font-size:12px;color:#6b7280;margin-bottom:14px">Sent to derek@fc.com, nathan@fc.com — reply to include everyone.</div>';
  assert.equal(typedText(email('<p>Hello there, here is the plan.</p>', { note })).typed, 'hello there, here is the plan.');
}

// ═══ 2. How alike two texts are ═══
assert.equal(likeness('the quick brown fox', 'the quick brown fox'), 1);
assert.equal(likeness('the quick brown fox', 'lazy dogs sleep late'), 0);
assert.equal(likeness('', ''), 1);
assert.equal(likeness('', 'something'), 0);
assert.equal(likeness('Hello, World!', 'hello world'.replace('h', 'H')), 0.5, 'case is the caller\'s job (texts arrive lowercased); punctuation at the edges is ignored');
{
  // One change near the start AND one near the end still reads as the same email (a prefix/suffix measure would miss it).
  const base = Array.from({ length: 60 }, (_, n) => `word${n}`).join(' ');
  const edited = `good morning ${base.split(' ').slice(2, 58).join(' ')} talk soon`;
  assert.ok(likeness(base, edited) >= 0.9);
}
assert.ok(likeness(typedText(email(LONG_A)).typed, typedText(email(LONG_B)).typed) >= 0.9, 'two versions of one draft');
assert.ok(likeness(typedText(email(LONG_A)).typed, typedText(email(OTHER_LONG)).typed) < 0.5, 'two different long emails');
assert.ok(REPEAT_LIKENESS === 0.8 && SHORT_WORDS === 12);

// ═══ 3. The Nov 24 shape: three separate copies at 6:11, an older version of the draft sent again at 6:13 ═══
const SUBJECT = 'Fossil Creek portal: where things stand';
const sent611 = ['derek@fc.com', 'nathan@fc.com', 'joe@fc.com'].map((to, n) => row(`row-${n}`, to, SUBJECT, email(LONG_A), 2 - n / 60));
{
  const hit = repeatCheck(sent611, { recipients: ['Derek@FC.com', 'nathan@fc.com', 'joe@fc.com'], subject: SUBJECT, bodyHtml: email(LONG_B) }, NOW);
  assert.ok(hit, 'the second copy is caught although its wording differs');
  assert.deepEqual(hit!.who.map(w => w.email), ['derek@fc.com', 'nathan@fc.com', 'joe@fc.com']);
  assert.equal(hit!.exact, false);
  assert.equal(hit!.token, 'row-2', 'the override names the newest earlier email');
  assert.equal(repeatSentence(hit!, NOW), 'derek@fc.com, nathan@fc.com and joe@fc.com already got this email from you at 6:11 PM (2 minutes ago).');
  assert.equal(repeatSentence(hit!, NOW, e => e.split('@')[0].replace(/^./, c => c.toUpperCase())), 'Derek, Nathan and Joe already got this email from you at 6:11 PM (2 minutes ago).');

  // The identical email again inside 10 minutes: the old exact guard, now part of the same answer.
  const same = repeatCheck(sent611, { recipients: ['derek@fc.com', 'nathan@fc.com', 'joe@fc.com'], subject: SUBJECT, bodyHtml: email(LONG_A) }, NOW);
  assert.equal(same!.exact, true);
  assert.match(repeatSentence(same!, NOW), /already got this exact email from you/);

  // Adding one new person: the three who have it are named, the new one is not, and it is not "exact".
  const plusOne = repeatCheck(sent611, { recipients: ['derek@fc.com', 'nathan@fc.com', 'joe@fc.com', 'new@fc.com'], subject: SUBJECT, bodyHtml: email(LONG_A) }, NOW);
  assert.deepEqual(plusOne!.who.map(w => w.email), ['derek@fc.com', 'nathan@fc.com', 'joe@fc.com']);
  assert.equal(plusOne!.exact, false);

  // Only someone new: nothing to warn about.
  assert.equal(repeatCheck(sent611, { recipients: ['new@fc.com'], subject: SUBJECT, bodyHtml: email(LONG_A) }, NOW), null);
}

// ═══ 4. What must NOT warn ═══
{
  const m = (typed: string, opts: { quote?: string } = {}) => ({ recipients: ['dana@client.com'], subject: 'Re: 8026 Vantage', bodyHtml: email(typed, opts) });
  // Two different long emails with the same subject.
  assert.equal(repeatCheck([row('a', 'dana@client.com', '8026 Vantage', email(OTHER_LONG), 30)], m(LONG_A), NOW), null);
  // Two different short emails: they share the whole signature, and nothing else.
  assert.equal(repeatCheck([row('a', 'dana@client.com', '8026 Vantage', email('<p>Thanks, got it.</p>'), 30)], m('<p>Running five minutes late.</p>'), NOW), null);
  // The same short reply to two different messages in one thread.
  const q1 = quote('Tue, Nov 24, 2026 at 9:00 AM', 'Does Thursday work?'), q2 = quote('Tue, Nov 24, 2026 at 2:30 PM', 'And the keys by Friday?');
  assert.equal(repeatCheck([row('a', 'dana@client.com', 'Re: 8026 Vantage', email('<p>Sounds good.</p>', { quote: q1 }), 200)], m('<p>Sounds good.</p>', { quote: q2 }), NOW), null);
  // ...but the same short reply to the SAME message is a repeat.
  assert.ok(repeatCheck([row('a', 'dana@client.com', 'Re: 8026 Vantage', email('<p>Sounds good.</p>', { quote: q1 }), 200)], m('<p>Sounds good.</p>', { quote: q1 }), NOW));
  // A short email that is the very same, no quote: a repeat. One word different: not judged (too short to call).
  assert.ok(repeatCheck([row('a', 'dana@client.com', '8026 Vantage', email('<p>Thanks, got it.</p>'), 200)], m('<p>Thanks, got it.</p>'), NOW));
  assert.equal(repeatCheck([row('a', 'dana@client.com', '8026 Vantage', email('<p>Thanks, got it.</p>'), 200)], m('<p>Thanks, have it.</p>'), NOW), null);
  // Nothing typed at all (files only): never judged by wording...
  assert.equal(repeatCheck([row('a', 'dana@client.com', '8026 Vantage', email(''), 200)], m(''), NOW), null);
  // ...except the identical email inside 10 minutes (the double click the old guard was written for).
  assert.equal(repeatCheck([row('a', 'dana@client.com', '8026 Vantage', email(''), 5)], m(''), NOW)!.exact, true);
  assert.equal(repeatCheck([row('a', 'dana@client.com', '8026 Vantage', email(''), 11)], m(''), NOW), null);
  // A different subject, a different person, a look-alike address.
  assert.equal(repeatCheck([row('a', 'dana@client.com', 'Lease draft', email(LONG_A), 30)], m(LONG_A), NOW), null);
  assert.equal(repeatCheck([row('a', 'someone@else.com', '8026 Vantage', email(LONG_A), 30)], m(LONG_A), NOW), null);
  assert.equal(repeatCheck([row('a', 'jimdana@client.com', '8026 Vantage', email(LONG_A), 30)], m(LONG_A), NOW), null, 'dana@ is not jimdana@');
  assert.equal(repeatCheck([row('a', 'dana@client.com.mx', '8026 Vantage', email(LONG_A), 30)], m(LONG_A), NOW), null);
}

// ═══ 5. Window, subject, address forms, Cc and Bcc ═══
{
  const m = { recipients: ['dana@client.com'], subject: '8026 Vantage', bodyHtml: email(LONG_A) };
  assert.ok(repeatCheck([row('a', 'dana@client.com', '8026 Vantage', email(LONG_B), 23 * 60 + 59)], m, NOW), '23 h 59 min ago: inside');
  assert.equal(repeatCheck([row('a', 'dana@client.com', '8026 Vantage', email(LONG_B), 24 * 60 + 1)], m, NOW), null, '24 h 01 min ago: outside');
  assert.equal(repeatCheck([row('a', 'dana@client.com', '8026 Vantage', email(LONG_B), -5)], m, NOW), null, 'a row dated in the future is not evidence');
  assert.equal(repeatCheck([{ ...row('a', 'dana@client.com', '8026 Vantage', email(LONG_B), 5), email_at: 'not a date' }], m, NOW), null);
  assert.ok(repeatCheck([{ ...row('a', 'dana@client.com', '8026 Vantage', email(LONG_B), 5), email_at: null, created_at: minsAgo(5) }], m, NOW), 'created_at stands in when email_at is missing');
  assert.ok(repeatCheck([row('a', 'dana@client.com', 'RE: Fwd:  8026   Vantage', email(LONG_B), 30)], m, NOW), '"Re:" / "Fwd:" and spacing are ignored');
  assert.ok(repeatCheck([row('a', '"Client, Dana" <Dana@Client.com>, other@x.com', '8026 Vantage', email(LONG_B), 30)], m, NOW), 'a display name with a comma');
  assert.ok(repeatCheck([row('a', 'other@x.com', '8026 Vantage', email(LONG_B), 30, { cc_emails: 'dana@client.com' })], m, NOW), 'she was on Cc last time');
  assert.ok(repeatCheck([row('a', 'other@x.com', '8026 Vantage', email(LONG_B), 30, { bcc_emails: 'dana@client.com' })], m, NOW), 'she was on Bcc last time');
  assert.ok(repeatCheck([row('a', 'dana@client.com', '8026 Vantage', email(LONG_B), 30)], { ...m, recipients: ['other@x.com', 'Dana Client <dana@client.com>'] }, NOW));
  // A row stored without its HTML (older rows): judged on its plain text.
  assert.ok(repeatCheck([{ ...row('a', 'dana@client.com', '8026 Vantage', email(LONG_B), 30), body_html: null }], m, NOW));
  // The newest matching email is the one named, per person and overall.
  const two = repeatCheck([row('old', 'dana@client.com', '8026 Vantage', email(LONG_B), 300), row('new', 'dana@client.com', '8026 Vantage', email(LONG_B), 40)], m, NOW)!;
  assert.equal(two.token, 'new');
  assert.equal(two.who[0].at, minsAgo(40));
  assert.equal(repeatCheck([], m, NOW), null);
  assert.equal(repeatCheck([row('a', 'dana@client.com', '8026 Vantage', email(LONG_B), 30)], { ...m, subject: '  ' }, NOW), null, 'no subject: nothing to match on');
  assert.deepEqual(addrTokens('Bob <BOB@x.com>; amy@y.com', null, 'bob@x.com, not-an-address'), ['bob@x.com', 'amy@y.com']);
}

// ═══ 6. Wording of the box ═══
assert.equal(repeatWhen(minsAgo(0), NOW), '6:13 PM (just now)');
assert.equal(repeatWhen(minsAgo(1), NOW), '6:12 PM (1 minute ago)');
assert.equal(repeatWhen(minsAgo(125), NOW), '4:08 PM (2 hours ago)');
assert.equal(repeatWhen(minsAgo(20 * 60), NOW), '10:13 PM yesterday (20 hours ago)');
assert.equal(repeatSentence({ who: [{ email: 'a@x.com', at: minsAgo(3) }], at: minsAgo(3), exact: false, token: 't' }, NOW), 'a@x.com already got this email from you at 6:10 PM (3 minutes ago).');
assert.match(repeatSentence({ who: ['a', 'b', 'c', 'd', 'e', 'f'].map(n => ({ email: `${n}@x.com`, at: minsAgo(3) })), at: minsAgo(3), exact: false, token: 't' }, NOW), /^a@x\.com, b@x\.com, c@x\.com, d@x\.com and 2 more already got/);

// ═══ 7. The older helpers still behave ═══
assert.equal(sameWording({ typed: '', quoted: '' }, { typed: '', quoted: '' }), false);
assert.equal(isDuplicateSend([{ to_email: 'a@x.com', subject: 'Hi', body: 'Same  text' }], ['a@x.com'], ['hi'], 'Same text'), true);
assert.equal(isDuplicateSend([{ to_email: 'a@x.com', subject: 'Hi', body: 'Same text' }], ['a@x.com', 'b@x.com'], ['hi'], 'Same text'), false);

console.log('repeat-check: ok');
