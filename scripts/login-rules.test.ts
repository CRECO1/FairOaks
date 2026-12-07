// Rules about logins: device names, unused logins, who may pause whom, new passwords.
// Run: npx tsx scripts/login-rules.test.ts
import assert from 'node:assert/strict';
import { PASSWORD_MIN, UNUSED_DAYS, daysSince, deviceLabel, isBrowser, loginActionProblem, passwordProblem, usageFlag, type LoginAction } from '../src/lib/login-rules';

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

console.log(`login-rules: ok (${n} checks)`);
