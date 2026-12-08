// The browser's half of the sign-in check-in: when it asks the server, when it holds back, and what each answer means.
// Run: npx tsx scripts/session-checkin-client.test.ts
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { checkInSession, confirmEnded } from '../src/lib/session-checkin-client';
import { CHECKIN_EVERY_MS } from '../src/lib/login-rules';

let n = 0;
const eq = <T>(a: T, b: T, what: string) => { n++; assert.equal(a, b, what); };
const ok = (cond: unknown, what: string) => { n++; assert.ok(cond, what); };

const b64u = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
const tokenFor = (sid: string) => `${b64u({ alg: 'HS256' })}.${b64u({ sub: 'u1', session_id: sid })}.sig`;
const A = tokenFor('3f0c2a44-1b7e-4c59-9a1d-0e8f6b2c7d10');
const B = tokenFor('9b1d6c2e-5a4f-4e3b-8c7d-1f2a3b4c5d6e');

// A made-up clock and a made-up server
let clock = 1_800_000_000_000;
Date.now = () => clock;
let calls = 0;
let answer: () => Response | Promise<Response> = () => new Response(JSON.stringify({ ok: true, recorded: false }), { status: 200 });
globalThis.fetch = (async () => { calls++; return answer(); }) as typeof fetch;
const json = (status: number, body: unknown) => () => new Response(JSON.stringify(body), { status });

async function main() {
  eq(await checkInSession(null), 'skipped', 'no sign-in: nothing to ask');
  eq(calls, 0, 'and the server is not asked');

  eq(await checkInSession(A), 'ok', 'the first check-in asks the server');
  eq(calls, 1, 'once');

  clock += 60_000;
  eq(await checkInSession(A), 'skipped', 'a minute later (a click back into the window): too soon, held back');
  eq(calls, 1, 'the server is not asked again');

  // The fault this file was written for: a browser fires a repeating 5-minute timer a millisecond or two UNDER five minutes
  // after the last turn. Held back as "too soon", the next check-in would be ten minutes after the last one.
  clock += CHECKIN_EVERY_MS - 60_000 - 1;
  eq(await checkInSession(A), 'skipped', 'one millisecond under five minutes, not from the timer: held back');
  eq(calls, 1, 'not asked');
  eq(await checkInSession(A, true), 'ok', 'the same moment, from the timer: never held back');
  eq(calls, 2, 'the server is asked');

  clock += CHECKIN_EVERY_MS;
  eq(await checkInSession(A), 'ok', 'five full minutes later: asked without the timer too');
  eq(calls, 3, 'asked');

  clock += 1_000;
  eq(await checkInSession(B), 'ok', 'a different sign-in in the same browser is asked about at once');
  eq(calls, 4, 'asked');

  // What each answer means
  clock += CHECKIN_EVERY_MS;
  answer = json(401, { error: 'Unauthorized' });
  eq(await checkInSession(B), 'ended', '401: the sign-in was refused');
  clock += 1_000;
  eq(await checkInSession(B), 'ended', 'a refused check-in is not remembered as done: it is asked again');
  answer = json(403, { error: 'This login is paused.', paused: true });
  eq(await checkInSession(B), 'paused', '403 with paused: the login is paused');
  answer = json(403, { error: 'Forbidden' });
  eq(await checkInSession(B), 'skipped', '403 without paused (a firewall, a blocked request) signs nobody out');
  for (const status of [429, 500, 502, 503]) { answer = json(status, { error: 'x' }); eq(await checkInSession(B), 'skipped', `${status} signs nobody out`); }
  answer = () => { throw new TypeError('Failed to fetch'); };
  eq(await checkInSession(B), 'skipped', 'offline signs nobody out');

  // Two at once never overlap
  let release: (r: Response) => void = () => {};
  answer = () => new Promise<Response>(res => { release = res; });
  const before = calls;
  const first = checkInSession(B, true);
  eq(await checkInSession(B, true), 'skipped', 'a second check-in while one is still out is held back');
  release(new Response('{}', { status: 200 }));
  eq(await first, 'ok', 'and the first one finishes');
  eq(calls, before + 1, 'the server was asked once');

  // After "ended": only the sign-in system's own plain refusal confirms it
  eq(await confirmEnded(async () => ({ data: { user: { id: 'u1' } }, error: null })), false, 'the sign-in turns out to be fine: stay signed in');
  eq(await confirmEnded(async () => ({ data: { user: null }, error: { status: 403 } })), true, 'plainly refused: signed out');
  eq(await confirmEnded(async () => ({ data: { user: null }, error: { status: 400 } })), true, 'no sign-in left in the browser: signed out');
  eq(await confirmEnded(async () => ({ data: { user: null }, error: { status: 429 } })), false, 'the sign-in system is busy: stay signed in');
  eq(await confirmEnded(async () => ({ data: { user: null }, error: { status: 503 } })), false, 'the sign-in system is down: stay signed in');
  eq(await confirmEnded(async () => ({ data: { user: null }, error: { status: 0 } })), false, 'offline: stay signed in');
  eq(await confirmEnded(async () => ({ data: { user: null }, error: null })), false, 'no answer either way: stay signed in');
  eq(await confirmEnded(async () => { throw new Error('boom'); }), false, 'a crash while asking: stay signed in');

  // The CRM's timer must use the "from the timer" form, or the fault above comes back
  const app = readFileSync(new URL('../src/components/crm/CRMApp.tsx', import.meta.url), 'utf8');
  ok(/setInterval\(\(\) => \{ void tick\(true\); \}, CHECKIN_EVERY_MS\)/.test(app), 'CRMApp: the 5-minute timer checks in with "from the timer" set');
  ok(/checkInSession\(tokenRef\.current, onTimer\)/.test(app), 'CRMApp: and passes it to the check-in');

  console.log(`session-checkin-client: ok (${n} checks)`);
}
main().catch(e => { console.error(e); process.exit(1); });
