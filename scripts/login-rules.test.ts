// Rules about logins: device names, unused logins, who may pause whom, new passwords.
// Run: npx tsx scripts/login-rules.test.ts
import assert from 'node:assert/strict';
import {
  CHECKIN_GRACE_MIN, PASSWORD_MIN, UNUSED_DAYS, daysSince, deviceLabel, deviceNews, isBrowser, isDeviceCookie, isUuid, latestTime, loginActionProblem,
  noticeWords, isPlainRefusal, noProfileVerdict, passwordProblem, sessionIdFromToken, signInNotice, usageFlag, type LoginAction, type SignInRow,
} from '../src/lib/login-rules';

let n = 0;
const ok = (cond: unknown, what: string) => { n++; assert.ok(cond, what); };
const eq = <T>(a: T, b: T, what: string) => { n++; assert.equal(a, b, what); };

// ── Device names ─────────────────────────────────────────────────────────────
const UA = {
  chromeMac: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36',
  safariMac: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.1 Safari/605.1.15',
  safariIphone: 'Mozilla/5.0 (iPhone; CPU iPhone OS 19_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.1 Mobile/15E148 Safari/604.1',
  chromeIphone: 'Mozilla/5.0 (iPhone; CPU iPhone OS 19_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/142.0.7444.77 Mobile/15E148 Safari/604.1',
  safariIpad: 'Mozilla/5.0 (iPad; CPU OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.6 Mobile/15E148 Safari/604.1',
  chromeWin: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36',
  edgeWin: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36 Edg/142.0.0.0',
  firefoxWin: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:145.0) Gecko/20100101 Firefox/145.0',
  firefoxIphone: 'Mozilla/5.0 (iPhone; CPU iPhone OS 19_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/145.0 Mobile/15E148 Safari/605.1.15',
  chromeAndroid: 'Mozilla/5.0 (Linux; Android 16; Pixel 10) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Mobile Safari/537.36',
  samsung: 'Mozilla/5.0 (Linux; Android 15; SM-S938U) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/28.0 Chrome/130.0.0.0 Mobile Safari/537.36',
  operaMac: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36 OPR/124.0.0.0',
  chromeOs: 'Mozilla/5.0 (X11; CrOS x86_64 16433.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36',
  chromeLinux: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36',
};
eq(deviceLabel(UA.chromeMac), 'Chrome on Mac', 'Chrome on a Mac');
eq(deviceLabel(UA.safariMac), 'Safari on Mac', 'Safari on a Mac');
eq(deviceLabel(UA.safariIphone), 'Safari on iPhone', 'Safari on an iPhone');
eq(deviceLabel(UA.chromeIphone), 'Chrome on iPhone', 'Chrome on an iPhone');
eq(deviceLabel(UA.safariIpad), 'Safari on iPad', 'Safari on an iPad');
eq(deviceLabel(UA.chromeWin), 'Chrome on Windows', 'Chrome on Windows');
eq(deviceLabel(UA.edgeWin), 'Edge on Windows', 'Edge is not called Chrome');
eq(deviceLabel(UA.firefoxWin), 'Firefox on Windows', 'Firefox');
eq(deviceLabel(UA.firefoxIphone), 'Firefox on iPhone', 'Firefox on an iPhone');
eq(deviceLabel(UA.chromeAndroid), 'Chrome on Android', 'Android is not called Linux');
eq(deviceLabel(UA.samsung), 'Samsung Internet on Android', 'Samsung Internet is not called Chrome');
eq(deviceLabel(UA.operaMac), 'Opera on Mac', 'Opera is not called Chrome');
eq(deviceLabel(UA.chromeOs), 'Chrome on Chromebook', 'a Chromebook');
eq(deviceLabel(UA.chromeLinux), 'Chrome on Linux', 'Linux');
for (const [k, v] of Object.entries(UA)) ok(isBrowser(v), `${k} is a browser`);

eq(deviceLabel('curl/8.7.1'), 'A program (curl)', 'curl');
eq(deviceLabel('node'), 'A program (node)', 'a server');
eq(deviceLabel('python-requests/2.32.3'), 'A program (python-requests)', 'a script');
eq(deviceLabel('Go-http-client/2.0'), 'A program (Go-http-client)', 'another program');
eq(deviceLabel('supabase-js-node/2.105.1'), 'A program (supabase-js-node)', 'the database library on a server');
eq(deviceLabel('Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)'), 'A program', 'a crawler dressed as a browser');
eq(deviceLabel('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/142.0.0.0 Safari/537.36'), 'A program', 'an automated browser');
eq(deviceLabel(''), 'Unknown device', 'empty');
eq(deviceLabel('   '), 'Unknown device', 'spaces');
eq(deviceLabel(null), 'Unknown device', 'null');
eq(deviceLabel(undefined), 'Unknown device', 'undefined');
eq(deviceLabel('<script>alert(1)</script>'), 'A program', 'never echoes a strange string');
ok(deviceLabel('x'.repeat(5000)).length < 60, 'a huge string gives a short name');
for (const s of ['curl/8.7.1', 'node', '', null, undefined, 'Mozilla/5.0 (compatible; Googlebot/2.1)', 'Mozilla/5.0']) ok(!isBrowser(s), `not a browser: ${String(s).slice(0, 30)}`);

// ── Unused logins ────────────────────────────────────────────────────────────
const NOW = Date.parse('2026-12-07T15:00:00Z');
const ago = (days: number, extraMs = 0) => new Date(NOW - days * 86_400_000 - extraMs).toISOString();
eq(daysSince(ago(0), NOW), 0, 'today');
eq(daysSince(ago(1, -1), NOW), 0, 'just under a day');
eq(daysSince(ago(1), NOW), 1, 'exactly a day');
eq(daysSince(ago(59, 1000), NOW), 59, '59 days');
eq(daysSince(null, NOW), null, 'never');
eq(daysSince('', NOW), null, 'empty');
eq(daysSince('not a date', NOW), null, 'unreadable');
eq(daysSince(new Date(NOW + 3_600_000).toISOString(), NOW), 0, 'a clock an hour ahead is not negative');
eq(UNUSED_DAYS, 60, 'the flag is 60 days');
eq(usageFlag(ago(0), ago(200), NOW), 'ok', 'used today');
eq(usageFlag(ago(59, 1000), ago(200), NOW), 'ok', '59 days is not flagged');
eq(usageFlag(ago(60), ago(200), NOW), 'unused', '60 days is flagged');
eq(usageFlag(ago(72), ago(200), NOW), 'unused', '72 days is flagged');
eq(usageFlag(null, ago(28), NOW), 'never', 'created four weeks ago and never used');
eq(usageFlag(null, ago(7), NOW), 'never', 'a week old and never used');
eq(usageFlag(null, ago(6), NOW), 'ok', 'a fresh invite is not flagged');
eq(usageFlag(null, null, NOW), 'ok', 'nothing known is not flagged');
eq(usageFlag('garbage', ago(100), NOW), 'never', 'an unreadable last-active counts as never');

// ── Who may do what ──────────────────────────────────────────────────────────
const owner = { id: 'zack', role: 'super_admin' }, admin = { id: 'brian', role: 'admin' }, agent = { id: 'robert', role: 'agent' };
const ACTIONS: LoginAction[] = ['pause', 'unpause', 'sign_out'];
for (const a of ACTIONS) {
  eq(loginActionProblem(owner, admin, a), null, `owner may ${a} an admin`);
  eq(loginActionProblem(owner, agent, a), null, `owner may ${a} an agent`);
  eq(loginActionProblem(owner, { id: 'ghost', role: null }, a), null, `owner may ${a} a login with no profile`);
  ok(loginActionProblem(admin, agent, a), `an admin may not ${a} an agent`);
  ok(loginActionProblem(admin, owner, a), `an admin may not ${a} the owner`);
  ok(loginActionProblem(agent, admin, a), `an agent may not ${a} an admin`);
  ok(loginActionProblem(agent, agent, a), `an agent may not ${a} themselves`);
  ok(loginActionProblem({ id: 'x', role: null }, agent, a), `no role may not ${a}`);
  ok(loginActionProblem(owner, owner, a), `the owner may not ${a} their own login from the team screen`);
  ok(loginActionProblem(owner, { id: 'second-owner', role: 'super_admin' }, a), `one owner may not ${a} another`);
  ok(loginActionProblem(owner, { id: '', role: 'agent' }, a), `no target, no ${a}`);
}
ok(/pause your own/.test(loginActionProblem(owner, owner, 'pause') ?? ''), 'pausing yourself is named');
ok(/Sign out everywhere/.test(loginActionProblem(owner, owner, 'sign_out') ?? ''), 'your own sign-out points to Settings');
ok(/owner/.test(loginActionProblem(admin, agent, 'pause') ?? ''), 'a non-owner is told it is owner-only');

// ── New passwords ────────────────────────────────────────────────────────────
const good = 'correct horse 42!';
eq(PASSWORD_MIN, 12, 'the minimum is 12');
eq(passwordProblem(good, good), null, 'a good password');
eq(passwordProblem(good, good, 'old password 1'), null, 'a good password, different from the current one');
ok(passwordProblem('short1!', 'short1!'), 'too short');
ok(passwordProblem('a'.repeat(11), 'a'.repeat(11)), '11 characters');
eq(passwordProblem('abcdefghijkl', 'abcdefghijkl'), null, 'exactly 12 is allowed');
ok(passwordProblem(' '.repeat(14), ' '.repeat(14)), 'only spaces');
ok(passwordProblem('aaaaaaaaaaaaaa', 'aaaaaaaaaaaaaa'), 'one character repeated');
ok(passwordProblem('abababababab', 'abababababab'), 'two characters repeated');
ok(passwordProblem(good, good + 'x'), 'the two entries differ');
ok(passwordProblem(good, good, good), 'same as the current password');
ok(passwordProblem('x1!'.repeat(25), 'x1!'.repeat(25)), '75 characters is past what the sign-in system keeps');
eq(passwordProblem('x1!y'.repeat(18), 'x1!y'.repeat(18)), null, '72 characters is allowed');
ok(passwordProblem('é'.repeat(40) + 'abc1', 'é'.repeat(40) + 'abc1'), 'counted in bytes: 40 accented letters are 80 bytes');
ok(/12/.test(passwordProblem('short', 'short') ?? ''), 'the message names the minimum');
ok(/match/.test(passwordProblem(good, 'something else 99') ?? ''), 'the message says they do not match');

// ── The sign-in record ─────────────────────────────────────────────────────
const SID = '3f0c2a44-1b7e-4c59-9a1d-0e8f6b2c7d10';
const b64u = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
const tokenWith = (payload: unknown) => `${b64u({ alg: 'HS256' })}.${b64u(payload)}.sig`;
eq(sessionIdFromToken(tokenWith({ sub: 'u1', session_id: SID })), SID, 'the sign-in is read from the token');
eq(sessionIdFromToken(tokenWith({ sub: 'u1', session_id: SID.toUpperCase() })), SID, 'in one spelling, whatever the case');
eq(sessionIdFromToken(tokenWith({ sub: 'u1', name: 'José Ñandú ✓', session_id: SID })), SID, 'accented letters elsewhere in the token do not break it');
eq(sessionIdFromToken(tokenWith({ sub: 'u1' })), null, 'a token with no sign-in in it');
eq(sessionIdFromToken(tokenWith({ session_id: 'not-a-uuid' })), null, 'a sign-in that is not an id is refused');
eq(sessionIdFromToken(tokenWith({ session_id: 42 })), null, 'a number is refused');
eq(sessionIdFromToken('abc.def'), null, 'garbage');
eq(sessionIdFromToken('abc'), null, 'no dots');
eq(sessionIdFromToken(''), null, 'empty');

// Only a plain refusal may sign a browser out
for (const s of [400, 401, 403, 404, 422]) eq(isPlainRefusal(s), true, `${s} is the sign-in system saying no`);
eq(isPlainRefusal(429), false, 'too many requests is the system being busy, not a refusal');
eq(isPlainRefusal(408), false, 'a timeout is not a refusal');
for (const s of [500, 502, 503, 504]) eq(isPlainRefusal(s), false, `${s} is the system being down`);
eq(isPlainRefusal(0), false, 'no answer at all (offline)');
eq(isPlainRefusal(200), false, 'a good answer');
eq(isPlainRefusal(undefined), false, 'no status');
eq(isPlainRefusal(null), false, 'null');
eq(isPlainRefusal('401'), false, 'text is not a status');

// No profile row came back: a first login, or a browser the database has cut off?
{
  const NOW = Date.parse('2026-12-08T15:00:00Z');
  eq(noProfileVerdict({ user: { banned_until: null }, error: null }, NOW), 'first_login', 'the sign-in is fine: a real first login');
  eq(noProfileVerdict({ user: {}, error: null }, NOW), 'first_login', 'no pause field at all: a real first login');
  eq(noProfileVerdict({ user: { banned_until: '2026-12-08T14:00:00Z' }, error: null }, NOW), 'first_login', 'a pause that has run out is not a pause');
  eq(noProfileVerdict({ user: { banned_until: '2126-11-14T00:00:00Z' }, error: null }, NOW), 'paused', 'a paused login is not a first login');
  eq(noProfileVerdict({ user: { banned_until: 'nonsense' }, error: null }, NOW), 'first_login', 'an unreadable pause date is not a pause');
  for (const st of [400, 401, 403, 404]) eq(noProfileVerdict({ user: null, error: { status: st } }, NOW), 'ended', `${st} from the sign-in system: the sign-in is over`);
  for (const st of [0, 408, 429, 500, 503]) eq(noProfileVerdict({ user: null, error: { status: st } }, NOW), 'unsure', `${st}: no clear answer, so nothing is created and nobody is signed out`);
  eq(noProfileVerdict({ user: null, error: {} }, NOW), 'unsure', 'an error with no status');
  eq(noProfileVerdict({ user: null, error: null }, NOW), 'unsure', 'no user and no error');
  eq(noProfileVerdict({ user: undefined, error: undefined }, NOW), 'unsure', 'nothing at all');
  eq(noProfileVerdict({ user: { banned_until: '2126-11-14T00:00:00Z' }, error: { status: 403 } }, NOW), 'ended', 'a refusal wins over whatever else came back');
}
eq(sessionIdFromToken(null), null, 'nothing');
eq(sessionIdFromToken(`x.${Buffer.from('[1,2]').toString('base64url')}.y`), null, 'a payload that is not an object');
ok(isUuid(SID) && !isUuid('3f0c2a44') && !isUuid(null) && !isUuid(`${SID} or 1=1`), 'only a whole id counts as an id');

const cookie = Buffer.alloc(32, 7).toString('base64url');
eq(cookie.length, 43, '32 random bytes are 43 characters');
ok(isDeviceCookie(cookie), 'a device cookie the server made is accepted');
ok(!isDeviceCookie(cookie.slice(1)) && !isDeviceCookie(`${cookie}x`) && !isDeviceCookie(`${cookie.slice(0, 42)};`) && !isDeviceCookie('') && !isDeviceCookie(undefined), 'anything else is thrown away');

eq(deviceNews({ baseline: false, deviceSeenBefore: false }), 'new', 'a browser this login has never used');
eq(deviceNews({ baseline: false, deviceSeenBefore: true }), 'known', 'a browser it has used before');
eq(deviceNews({ baseline: true, deviceSeenBefore: false }), 'known', 'already signed in when recording began: learned without a word');
eq(deviceNews({ baseline: true, deviceSeenBefore: true }), 'known', 'both');

const T0 = Date.parse('2026-12-08T15:00:00Z');
const min = (m: number) => T0 + m * 60_000;
const row = (over: Partial<SignInRow> = {}): SignInRow => ({ baseline: false, signedInAt: new Date(T0).toISOString(), checkedInAt: null, newDevice: null, ...over });
eq(signInNotice(row({ checkedInAt: new Date(min(1)).toISOString(), newDevice: true }), min(2)), 'new_device', 'the CRM opened on a new device');
eq(signInNotice(row({ checkedInAt: new Date(min(1)).toISOString(), newDevice: false }), min(2)), null, 'the CRM opened on a known device: not news');
eq(signInNotice(row({ checkedInAt: new Date(min(1)).toISOString(), newDevice: null }), min(600)), null, 'opened in the CRM, device unknown: not news');
eq(signInNotice(row(), min(CHECKIN_GRACE_MIN - 1)), null, 'not opened in the CRM yet, still inside the wait');
eq(signInNotice(row(), min(CHECKIN_GRACE_MIN)), 'outside_crm', 'never opened in the CRM after the wait');
eq(signInNotice(row(), min(60 * 24)), 'outside_crm', 'and a day later it still says so');
eq(signInNotice(row({ baseline: true }), min(60 * 24)), null, 'a sign-in from before recording began is never news');
eq(signInNotice(row({ baseline: true, checkedInAt: new Date(min(1)).toISOString(), newDevice: true }), min(5)), null, 'even if it was marked new');
eq(signInNotice(row({ signedInAt: 'not a date' }), min(600)), null, 'an unreadable date is "not yet", never an alarm');
eq(signInNotice(row({ signedInAt: new Date(min(30)).toISOString() }), T0), null, 'a clock that runs behind does not raise an alarm');
ok(CHECKIN_GRACE_MIN >= 15, 'the wait is longer than the 10 minutes between two checks, so one slow page load is not an alarm');

eq(latestTime(['2026-12-01T10:00:00Z', null, '2026-12-03T09:00:00+00:00', undefined, 'junk', '2026-12-02T23:59:59Z']), '2026-12-03T09:00:00.000Z', 'the latest of several times');
eq(latestTime([null, undefined, '', 'junk']), null, 'none');
eq(latestTime([]), null, 'empty');

for (const kind of ['new_device', 'outside_crm'] as const) for (const forOwner of [false, true]) {
  const w = noticeWords(kind, { email: 'agent@example.com', device: 'Chrome on Mac', when: 'Tue, Dec 8, 9:00 AM Central', forOwner });
  ok(w.subject.length > 10 && w.subject.length < 90, `${kind}: the subject fits a subject line`);
  ok(w.paragraphs.join(' ').includes('Chrome on Mac') && w.paragraphs.join(' ').includes('Tue, Dec 8, 9:00 AM Central'), `${kind}: says what and when`);
  eq(w.subject.includes('agent@example.com'), forOwner, `${kind}: the owner's copy names the login, the person's own copy does not need to`);
  ok(!/\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}/.test(w.subject + w.paragraphs.join(' ')), `${kind}: no address in it`);
  ok(/Pause login|Sign out everywhere|Change password/.test(w.paragraphs.join(' ')), `${kind}: says what to do`);
}

console.log(`login-rules: ok (${n} checks)`);
