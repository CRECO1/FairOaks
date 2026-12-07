import { NextRequest, NextResponse } from 'next/server';
import { getCrmProfileUser, unauthorized } from '@/lib/crm-auth';
import { adminClient, SUPABASE_URL } from '@/lib/supabase-admin';
import { userRateLimit } from '@/lib/user-ratelimit';
import { writeAuditLog } from '@/lib/audit';
import { passwordProblem, deviceLabel } from '@/lib/login-rules';
import { centralStamp, sendAccountNotice } from '@/lib/account-notice';

/**
 * POST /api/crm/account/password   { current, next }   ->   { ok: true }
 *
 * A signed-in person changes their own password (Settings > Security). Before this the only way was "Forgot password".
 *
 *  - The CURRENT password is proved here, on the server, by asking the sign-in system to accept it. That check opens a session of its
 *    own, which is closed again at once; nothing else about the caller's sessions changes in this route.
 *  - Five tries per 15 minutes per login, so a signed-in tab left open can't be used to guess the password.
 *  - The new password is set with the service role, so it does not depend on which of the sign-in system's own optional rules happen
 *    to be switched on for this project; the rules that matter (lib/login-rules.ts passwordProblem) are applied here.
 *  - It is recorded (password_changed) and the person gets a short email, so a change they did not make does not pass unnoticed.
 *
 * The Settings screen then signs the person's OTHER devices out (supabase.auth.signOut({ scope: 'others' })).
 */
export async function POST(req: NextRequest) {
  const user = await getCrmProfileUser(req);
  if (!user?.email) return unauthorized();

  const body = await req.json().catch(() => null) as { current?: unknown; next?: unknown } | null;
  const current = typeof body?.current === 'string' ? body.current : '';
  const next = typeof body?.next === 'string' ? body.next : '';
  if (!current) return NextResponse.json({ error: 'Enter your current password.' }, { status: 400 });
  const problem = passwordProblem(next, next, current);
  if (problem) return NextResponse.json({ error: problem }, { status: 400 });

  const rl = await userRateLimit('password-change', user.id, 5, '15 m');
  if (!rl.success) return NextResponse.json({ error: 'Too many tries. Wait 15 minutes and try again.' }, { status: 429 });

  const publicKey = (process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ?? '').trim();
  if (!publicKey) return NextResponse.json({ error: 'Server misconfigured' }, { status: 500 });

  let check: Response;
  try {
    check = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=password`, {
      method: 'POST', headers: { apikey: publicKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: user.email, password: current }), cache: 'no-store',
    });
  } catch { return NextResponse.json({ error: 'Could not check your current password. Try again.' }, { status: 502 }); }
  if (check.status === 400 || check.status === 401) return NextResponse.json({ error: 'The current password is not right.' }, { status: 400 });
  if (!check.ok) return NextResponse.json({ error: 'Could not check your current password. Try again in a minute.' }, { status: 502 });
  const opened = await check.json().catch(() => null) as { access_token?: string; user?: { id?: string } } | null;
  // The check signed in a second time. Close that extra session whatever happens next; it was only a test.
  if (opened?.access_token) {
    await fetch(`${SUPABASE_URL}/auth/v1/logout?scope=local`, { method: 'POST', headers: { apikey: publicKey, Authorization: `Bearer ${opened.access_token}` }, cache: 'no-store' }).catch(() => { /* it expires by itself */ });
  }
  if (opened?.user?.id !== user.id) return NextResponse.json({ error: 'The current password is not right.' }, { status: 400 });

  const { error } = await adminClient().auth.admin.updateUserById(user.id, { password: next });
  if (error) {
    console.error('[account/password] update failed:', error.message);
    const weak = /weak|pwned|leaked|character|length|different/i.test(error.message);
    return NextResponse.json({ error: weak ? `That password was not accepted: ${error.message}` : 'Could not change the password. Nothing was changed.' }, { status: weak ? 400 : 500 });
  }

  await writeAuditLog({ actorId: user.id, action: 'password_changed', targetType: 'login', targetId: user.id, metadata: { device: deviceLabel(req.headers.get('user-agent')) }, req });
  await sendAccountNotice(user.email, 'Your CRM password was changed', [
    `The password for your CRECO CRM login was changed on ${centralStamp()} from ${deviceLabel(req.headers.get('user-agent'))}.`,
    'If that was you, there is nothing to do.',
    'If it was not you, tell Zack right away and use "Forgot password" on the CRM sign-in screen to set a new one.',
  ]);
  return NextResponse.json({ ok: true });
}
