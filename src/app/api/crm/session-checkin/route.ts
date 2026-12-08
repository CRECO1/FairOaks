import { NextRequest, NextResponse } from 'next/server';
import { unauthorized } from '@/lib/crm-auth';
import { adminClient } from '@/lib/supabase-admin';
import { userRateLimit } from '@/lib/user-ratelimit';
import { DEVICE_COOKIE, deviceLabel, deviceNews, isDeviceCookie, isPlainRefusal, sessionIdFromToken } from '@/lib/login-rules';
import { RECORD, deviceKeyOf, getAuthSession, newDeviceCookie, notReady } from '@/lib/login-sessions';

/**
 * POST /api/crm/session-checkin        (no body)        ->   { ok: true, recorded: boolean }
 *
 * The CRM saying "this sign-in is open in me, in this browser". Called when the CRM opens and every few minutes while it is in use.
 * It does two jobs:
 *
 *  1. It is how a paused or signed-out login finds out quickly. The sign-in system is asked about the token on every call (this
 *     route is never served from the login cache): a sign-in that was ended gets 401, a paused login gets 403 { paused: true },
 *     and the CRM signs that browser out.
 *
 *  2. It writes the sign-in record: which browser (a private cookie that only this route ever receives), what it calls itself
 *     ("Chrome on Mac"), and whether this login has opened the CRM in this browser before. It keeps no address and no location.
 *
 * Until the database step has been run there is no record to write and this answers { recorded: false } without a word.
 * A problem writing the record is never the person's problem: they get { ok: true, recorded: false } and the server log gets the error.
 */

const COOKIE_DAYS = 400;          // the longest a browser will keep a cookie; renewed on every check-in
const STILL_HERE_MS = 4 * 60_000; // "still open" is written at most this often per sign-in

export async function POST(req: NextRequest) {
  // The token in the header is the sign-in being checked in, so it is the token that is asked about: never the cookie session
  // (a browser can hold two different sign-ins, and the answer must be about this one).
  const header = req.headers.get('authorization') ?? '';
  if (!header.startsWith('Bearer ')) return unauthorized();
  const token = header.slice(7);
  const { data: { user }, error: authError } = await adminClient().auth.getUser(token);
  if (authError || !user) {
    const status = (authError as { status?: number } | null)?.status ?? 0;
    // Only a plain refusal means "this sign-in is over". A sign-in system that is slow, busy or down must never sign anyone out.
    if (isPlainRefusal(status)) return unauthorized();
    return NextResponse.json({ error: 'The sign-in system did not answer. Nothing was changed.' }, { status: 503, headers: { 'Cache-Control': 'no-store' } });
  }

  const until = Date.parse(String((user as { banned_until?: string | null }).banned_until ?? ''));
  if (Number.isFinite(until) && until > Date.now()) return NextResponse.json({ error: 'This login is paused.', paused: true }, { status: 403, headers: { 'Cache-Control': 'no-store' } });

  const quiet = (recorded: boolean) => NextResponse.json({ ok: true, recorded }, { headers: { 'Cache-Control': 'no-store' } });

  const sid = sessionIdFromToken(token);
  if (!sid) return quiet(false);
  if (!(await userRateLimit('session-checkin', user.id, 60, '5 m')).success) return quiet(false);

  try {
    const db = adminClient();
    const { data: row, error } = await db.from(RECORD)
      .select('session_id, user_id, baseline, device_key, checked_in_at, last_seen_at').eq('session_id', sid).maybeSingle();
    if (error) { if (!notReady(error)) console.error('[session-checkin] read', error.message); return quiet(false); }
    if (row && row.user_id !== user.id) { console.error('[session-checkin] a sign-in recorded under another login', sid); return quiet(false); }

    const jar = req.cookies.get(DEVICE_COOKIE)?.value;
    const cookie = isDeviceCookie(jar) ? jar : newDeviceCookie();
    const key = deviceKeyOf(cookie);
    const now = new Date().toISOString();

    if (row?.checked_in_at) {
      // Already opened in the CRM. Just "still here". The device it was first opened on is kept: a browser that drops its cookie
      // must not rewrite history, and must not look like a second device.
      const last = row.last_seen_at ? Date.parse(row.last_seen_at as string) : 0;
      if (Date.now() - last > STILL_HERE_MS) {
        const { error: e } = await db.from(RECORD).update({ last_seen_at: now }).eq('session_id', sid);
        if (e) console.error('[session-checkin] still-here', e.message);
      }
    } else {
      // The first time the CRM opens on this sign-in: is this a browser this login has used before?
      const { data: seen, error: se } = await db.from(RECORD).select('session_id').eq('user_id', user.id).eq('device_key', key).neq('session_id', sid).limit(1);
      if (se) { console.error('[session-checkin] seen-before', se.message); return quiet(false); }
      const first = {
        device_key: key,
        device_label: deviceLabel(req.headers.get('user-agent')),
        checked_in_at: now,
        last_seen_at: now,
        new_device: deviceNews({ baseline: !!row?.baseline, deviceSeenBefore: (seen?.length ?? 0) > 0 }) === 'new',
      };
      if (row) {
        const { error: e } = await db.from(RECORD).update(first).eq('session_id', sid).is('checked_in_at', null);
        if (e) { console.error('[session-checkin] first open', e.message); return quiet(false); }
      } else {
        // The 10-minute watch has not seen this sign-in yet. When it began comes from the sign-in system, not from this browser.
        const s = await getAuthSession(db, sid);
        const { error: e } = await db.from(RECORD).upsert({
          session_id: sid, user_id: user.id, signed_in_at: s?.created_at ?? now, baseline: false,
          program_label: deviceLabel(s?.user_agent ?? req.headers.get('user-agent')), ...first,
        }, { onConflict: 'session_id' });
        if (e) { console.error('[session-checkin] first open (new row)', e.message); return quiet(false); }
      }
    }

    const res = quiet(true);
    res.cookies.set(DEVICE_COOKIE, cookie, { httpOnly: true, secure: true, sameSite: 'lax', path: '/api/crm/session-checkin', maxAge: COOKIE_DAYS * 86_400 });
    return res;
  } catch (e) {
    console.error('[session-checkin]', e);
    return quiet(false);
  }
}
