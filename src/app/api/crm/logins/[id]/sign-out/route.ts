import { NextRequest, NextResponse } from 'next/server';
import { getCrmSuperAdmin, forbidden, notFound } from '@/lib/crm-auth';
import { adminClient } from '@/lib/supabase-admin';
import { writeAuditLog } from '@/lib/audit';
import { isUuid, loginActionProblem } from '@/lib/login-rules';
import { endLoginSessions } from '@/lib/login-sessions';

/**
 * POST /api/crm/logins/<id>/sign-out        (no body)        ->   { ok: true, ended }      Account owner only.
 *
 * "Sign out everywhere" on another person: ends every open sign-in of that login, on every phone, computer and browser. It is what
 * the person's own Sign out everywhere does, done for them. The password is not changed and the login is not paused: they can sign
 * in again. To keep someone out, Pause the login (which now also does this).
 *
 * What happens to a CRM that is open at that moment: its next check-in (when the window is next used, five minutes at most) is
 * refused and it signs itself out; every server route refuses that sign-in from now on. A copied pass can still read through the
 * database's own door until it runs out (an hour at most).
 *
 * Needs the database step (supabase/login-security-2026-12.sql). Before it has been run this answers 409 and changes nothing.
 * Rules (lib/login-rules.ts): the owner only; for the owner's own login, Settings > Sign out everywhere; never another owner login.
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const caller = await getCrmSuperAdmin(req);
  if (!caller) return forbidden('Only the account owner can sign another login out.');
  if (!isUuid(id)) return NextResponse.json({ error: 'That login was not found.' }, { status: 400 });

  const db = adminClient();
  const { data: prof } = await db.from('crm_profiles').select('role').eq('id', id).maybeSingle();
  const problem = loginActionProblem({ id: caller.id, role: 'super_admin' }, { id, role: (prof?.role as string | undefined) ?? null }, 'sign_out');
  if (problem) return forbidden(problem);

  const { data: found, error: ge } = await db.auth.admin.getUserById(id);
  if (ge || !found?.user) return notFound('That login was not found.');

  const r = await endLoginSessions(db, id);
  if (!r.ready) return NextResponse.json({ error: 'This is not switched on yet (it needs the database step). Nothing was changed.' }, { status: 409 });
  if ('error' in r) {
    console.error('[logins/sign-out] failed:', r.error);
    return NextResponse.json({ error: 'The database refused. Nothing was changed.' }, { status: 502 });
  }

  await writeAuditLog({ actorId: caller.id, action: 'login_signed_out', targetType: 'login', targetId: id, metadata: { email: found.user.email ?? null, ended: r.ended }, req });
  return NextResponse.json({ ok: true, ended: r.ended });
}
