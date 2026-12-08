import { NextRequest, NextResponse } from 'next/server';
import { getCrmSuperAdmin, forbidden, notFound } from '@/lib/crm-auth';
import { adminClient } from '@/lib/supabase-admin';
import { writeAuditLog } from '@/lib/audit';
import { loginActionProblem } from '@/lib/login-rules';
import { endLoginSessions } from '@/lib/login-sessions';

/**
 * POST /api/crm/logins/<id>/pause   { paused: boolean }   ->   { ok: true, paused }      Account owner only.
 *
 * Pause a login: it can no longer sign in, and a session it already has stops being renewed. Nothing is deleted: the profile, the
 * deals, the contacts and the history all stay, and Un-pause puts the login back exactly as it was. Until now the only choice for a
 * login nobody should be using was Delete.
 *
 * It is the sign-in system's own "ban" with a far-off end date (a hundred years), which is how the one blocked login was set by hand.
 * Rules (lib/login-rules.ts): the owner only, never the owner's own login, never another owner login.
 *
 * If the person is signed in at this moment: once the database step (supabase/login-security-2026-12.sql) has been run, pausing
 * also ends their open sign-ins, so their CRM signs itself out at its next check-in (five minutes at most) and every server route
 * refuses them from now on. Before that step, what they have open keeps working until its current pass runs out (an hour at most).
 * No email is sent to them: pausing is the owner's call, and so is telling them.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const A_HUNDRED_YEARS = '876000h';

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const caller = await getCrmSuperAdmin(req);
  if (!caller) return forbidden('Only the account owner can pause a login.');
  if (!UUID.test(id)) return NextResponse.json({ error: 'That login was not found.' }, { status: 400 });
  const body = await req.json().catch(() => null) as { paused?: unknown } | null;
  if (typeof body?.paused !== 'boolean') return NextResponse.json({ error: 'paused must be true or false' }, { status: 400 });
  const paused = body.paused;

  const db = adminClient();
  const { data: prof } = await db.from('crm_profiles').select('role').eq('id', id).maybeSingle();
  const problem = loginActionProblem({ id: caller.id, role: 'super_admin' }, { id, role: (prof?.role as string | undefined) ?? null }, paused ? 'pause' : 'unpause');
  if (problem) return forbidden(problem);

  const { data: found, error: ge } = await db.auth.admin.getUserById(id);
  if (ge || !found?.user) return notFound('That login was not found.');

  const { error } = await db.auth.admin.updateUserById(id, { ban_duration: paused ? A_HUNDRED_YEARS : 'none' });
  if (error) {
    console.error('[logins/pause] update failed:', error.message);
    return NextResponse.json({ error: 'The sign-in system refused. Nothing was changed.' }, { status: 502 });
  }

  // A paused login should not stay signed in. Best effort: the pause itself has already taken, and stands whatever happens here.
  let ended: number | null = null;
  if (paused) {
    const r = await endLoginSessions(db, id);
    if (r.ready && 'error' in r) console.error('[logins/pause] could not end the open sign-ins:', r.error);
    else if (r.ready) ended = r.ended;
  }

  await writeAuditLog({ actorId: caller.id, action: paused ? 'login_paused' : 'login_unpaused', targetType: 'login', targetId: id, metadata: { email: found.user.email ?? null, ...(ended !== null ? { ended } : {}) }, req });
  return NextResponse.json({ ok: true, paused, signedOut: ended !== null });
}
