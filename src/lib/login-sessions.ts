import 'server-only';
import { createHash, randomBytes } from 'crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { deviceLabel } from '@/lib/login-rules';

// The sign-in record (supabase/login-security-2026-12.sql): the server's side of it. The rules about what counts as a new device
// or a sign-in outside the CRM are in lib/login-rules.ts (no database, tested on their own); this file only talks to the database.
//
// Everything here "waits quietly": until the database step has been run the table and the two functions do not exist, and every
// caller treats that as "not recording yet", never as an error a person sees.

/**
 * Emails about a new device or a sign-in outside the CRM. OFF: the watch runs silently first and only notes what it WOULD have
 * sent (crm_login_sessions.notice with an empty notified_at). Turned on by the owner's say-so after he has seen a week of that.
 */
export const LOGIN_NOTICES_ON = false;

export const RECORD = 'crm_login_sessions';

type PgErr = { code?: string; message?: string } | null | undefined;

/** True when the record's table or functions are not in the database yet. Nothing else counts: a real error must stay an error. */
export function notReady(e: PgErr): boolean {
  if (!e) return false;
  const code = e.code ?? '';
  if (code === '42P01' || code === '42883' || code === 'PGRST205' || code === 'PGRST202') return true;
  return /could not find the (table|function) /i.test(e.message ?? '') && /crm_login_sessions|crm_auth_sessions|crm_end_login_sessions|crm_login_gate_check/.test(e.message ?? '');
}

export type LoginGate = { gate: 'ok' | 'off' } | { gate: 'problem'; gate_problem: string };
/**
 * The cut-off rule's own health check (supabase/login-cutoff-2026-12.sql): does the database still refuse a pass whose sign-in
 * is gone, and still let an open one in? 'off' = that file has not been run. It is independent of the sign-in record.
 */
export async function loginGateState(db: SupabaseClient): Promise<LoginGate> {
  try {
    const { data, error } = await db.rpc('crm_login_gate_check');
    if (error) return notReady(error) ? { gate: 'off' } : { gate: 'problem', gate_problem: `its health check could not run: ${error.message}`.slice(0, 220) };
    return data === 'ok' ? { gate: 'ok' } : { gate: 'problem', gate_problem: String(data ?? 'its health check gave no answer').slice(0, 220) };
  } catch (e) {
    return { gate: 'problem', gate_problem: `its health check could not run: ${e instanceof Error ? e.message : String(e)}`.slice(0, 220) };
  }
}

/** A new private device cookie: 32 random bytes. It identifies a browser, nothing else; it is not a sign-in. */
export const newDeviceCookie = () => randomBytes(32).toString('base64url');
/** What is kept in the record for a device cookie: scrambled one way, so the table cannot be used to make the cookie. */
export const deviceKeyOf = (cookie: string) => createHash('sha256').update(`crm-device-v1:${cookie}`).digest('hex');

export type AuthSession = { session_id: string; user_id: string; created_at: string; last_used_at: string | null; user_agent: string | null };

/** The sign-in system's own list of open sign-ins. PostgREST returns at most 1000 rows; a handful of logins is nowhere near it. */
export async function listAuthSessions(db: SupabaseClient): Promise<{ ready: false } | { ready: true; sessions: AuthSession[] } | { ready: true; error: string }> {
  const { data, error } = await db.rpc('crm_auth_sessions');
  if (error) return notReady(error) ? { ready: false } : { ready: true, error: error.message };
  return { ready: true, sessions: (data ?? []) as AuthSession[] };
}

/** One open sign-in by its id, or null when it is not open (or the record is not there yet). */
export async function getAuthSession(db: SupabaseClient, sessionId: string): Promise<AuthSession | null> {
  const { data, error } = await db.rpc('crm_auth_sessions').eq('session_id', sessionId).limit(1);
  if (error) return null;
  return ((data ?? []) as AuthSession[])[0] ?? null;
}

/**
 * End every open sign-in of one login. `ended` is how many were open.
 * A sign-in made in the last few minutes may not be in the record yet (the watch runs every 10 minutes). It is written down first,
 * so ending it does not also erase that it ever happened. That write is best effort: it never stops the sign-out.
 */
export async function endLoginSessions(db: SupabaseClient, userId: string): Promise<{ ready: false } | { ready: true; ended: number } | { ready: true; error: string }> {
  const open = await db.rpc('crm_auth_sessions').eq('user_id', userId);
  if (open.error) {
    if (notReady(open.error)) return { ready: false };
    console.error('[login-sessions] could not list the open sign-ins before ending them:', open.error.message);
  } else if ((open.data ?? []).length) {
    const rows = ((open.data ?? []) as AuthSession[]).map(s => ({ session_id: s.session_id, user_id: s.user_id, signed_in_at: s.created_at, baseline: false, program_label: deviceLabel(s.user_agent) }));
    const { error: we } = await db.from(RECORD).upsert(rows, { onConflict: 'session_id', ignoreDuplicates: true });
    if (we) console.error('[login-sessions] could not write down the open sign-ins before ending them:', we.message);
  }
  const { data, error } = await db.rpc('crm_end_login_sessions', { p_user: userId });
  if (error) return notReady(error) ? { ready: false } : { ready: true, error: error.message };
  return { ready: true, ended: Number(data ?? 0) || 0 };
}
