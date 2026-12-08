import { NextRequest, NextResponse } from 'next/server';
import { getCrmSuperAdmin, forbidden, dbError } from '@/lib/crm-auth';
import { adminClient } from '@/lib/supabase-admin';
import { deviceLabel, latestTime, signInNotice, usageFlag } from '@/lib/login-rules';
import { RECORD, listAuthSessions, notReady } from '@/lib/login-sessions';

/**
 * GET /api/crm/logins   ->   { logins: [...] }      Account owner only.
 *
 * Every login in the sign-in system, whether or not it has a CRM profile, for the owner's team screen: who it is, its role, when its
 * password was last typed, and whether it is paused. (A profile is not proof a login exists and a login is not proof of a profile:
 * a blocked former login has no profile at all, and it is exactly the kind the owner should be able to see.)
 *
 * `passwordTypedAt` is the last time a password was entered, NOT the last time the CRM was used: a session lasts until someone signs
 * out, so a person who uses the CRM every day can show a date months old. The screen labels it that way.
 *
 * Once the database step (supabase/login-security-2026-12.sql) has been run, `record` is true and each login also carries what the
 * sign-in record knows: when it was last really used, which devices it is signed in on now, and its latest sign-ins. Before that
 * step `record` is false and those fields are empty; the screen then shows exactly what it showed before.
 */
const SIGN_INS_SHOWN = 8;
export async function GET(req: NextRequest) {
  const caller = await getCrmSuperAdmin(req);
  if (!caller) return forbidden('Only the account owner can see the logins.');
  const db = adminClient();

  type AuthUser = { id: string; email?: string | null; created_at?: string | null; last_sign_in_at?: string | null; banned_until?: string | null };
  const users: AuthUser[] = [];
  for (let page = 1; page <= 10; page++) {
    const { data, error } = await db.auth.admin.listUsers({ page, perPage: 200 });
    if (error) return dbError('api/crm/logins', error);
    const batch = (data?.users ?? []) as AuthUser[];
    users.push(...batch);
    if (batch.length < 200) break;
  }
  const { data: profiles, error: pe } = await db.from('crm_profiles').select('id, first_name, last_name, role, business_unit');
  if (pe) return dbError('api/crm/logins', pe);
  const byId = new Map((profiles ?? []).map(p => [p.id as string, p]));

  // The sign-in record. Any trouble reading it leaves the list as it was before the record existed, and says so in the server log.
  type Rec = { session_id: string; user_id: string; signed_in_at: string; baseline: boolean; program_label: string | null; device_label: string | null; checked_in_at: string | null; last_seen_at: string | null; new_device: boolean | null; ended_at: string | null };
  let record = false;
  const recByUser = new Map<string, Rec[]>();
  const liveById = new Map<string, { last_used_at: string | null }>();
  const unrecorded = new Map<string, Rec[]>();   // open sign-ins the 10-minute watch has not written down yet, per login
  const live = await listAuthSessions(db);
  if (live.ready && 'error' in live) console.error('[api/crm/logins] open sign-ins:', live.error);
  else if (live.ready) {
    const { data: recs, error: re } = await db.from(RECORD)
      .select('session_id, user_id, signed_in_at, baseline, program_label, device_label, checked_in_at, last_seen_at, new_device, ended_at')
      .order('signed_in_at', { ascending: false }).limit(1000);
    if (re) { if (!notReady(re)) console.error('[api/crm/logins] sign-in record:', re.message); }
    else {
      record = true;
      for (const s of live.sessions) liveById.set(s.session_id, { last_used_at: s.last_used_at });
      const known = new Set<string>();
      for (const r of (recs ?? []) as Rec[]) { known.add(r.session_id); const list = recByUser.get(r.user_id); if (list) list.push(r); else recByUser.set(r.user_id, [r]); }
      // The sign-in system's list is the truth about who is signed in NOW. A sign-in made in the last few minutes may not be in the
      // record yet; it must still show (and still offer Sign out everywhere), so it is listed from the live list as it stands.
      for (const s of live.sessions) {
        if (known.has(s.session_id)) continue;
        const r: Rec = { session_id: s.session_id, user_id: s.user_id, signed_in_at: s.created_at, baseline: false, program_label: deviceLabel(s.user_agent), device_label: null, checked_in_at: null, last_seen_at: null, new_device: null, ended_at: null };
        const list = unrecorded.get(s.user_id); if (list) list.push(r); else unrecorded.set(s.user_id, [r]);
      }
    }
  }

  const now = Date.now();
  const logins = users.map(u => {
    const p = byId.get(u.id);
    const until = u.banned_until ? Date.parse(u.banned_until) : NaN;
    const recs = [...(unrecorded.get(u.id) ?? []), ...(recByUser.get(u.id) ?? [])].sort((a, b) => Date.parse(b.signed_in_at) - Date.parse(a.signed_in_at));
    const open = recs.filter(r => liveById.has(r.session_id));
    const lastActiveAt = record
      ? latestTime([u.last_sign_in_at, ...recs.slice(0, 50).flatMap(r => [r.last_seen_at, r.signed_in_at]), ...open.map(r => liveById.get(r.session_id)!.last_used_at)])
      : null;
    return {
      id: u.id,
      email: u.email ?? '',
      name: p ? `${p.first_name ?? ''} ${p.last_name ?? ''}`.trim() : '',
      role: (p?.role as string | undefined) ?? null,
      businessUnit: (p?.business_unit as string | undefined) ?? null,
      hasProfile: !!p,
      createdAt: u.created_at ?? null,
      passwordTypedAt: u.last_sign_in_at ?? null,
      paused: Number.isFinite(until) && until > now,
      you: u.id === caller.id,
      lastActiveAt,
      usage: record ? usageFlag(lastActiveAt, u.created_at, now) : 'ok',
      openOn: open.map(r => r.device_label || r.program_label || 'Unknown device'),
      signIns: recs.slice(0, SIGN_INS_SHOWN).map(r => ({
        at: r.signed_in_at,
        device: r.device_label || r.program_label || 'Unknown device',
        // What the row says about itself, by the same rule the notices use. `before` = it was already signed in when recording began.
        kind: r.baseline ? 'before' : (signInNotice({ baseline: false, signedInAt: r.signed_in_at, checkedInAt: r.checked_in_at, newDevice: r.new_device }, now) ?? 'known'),
        open: liveById.has(r.session_id),
        endedAt: r.ended_at,
      })),
    };
  }).sort((a, b) => Number(b.hasProfile) - Number(a.hasProfile) || a.email.localeCompare(b.email));

  return NextResponse.json({ logins, record }, { headers: { 'Cache-Control': 'no-store' } });
}
