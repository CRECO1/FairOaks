import { NextRequest, NextResponse } from 'next/server';
import { getCrmProfileUser, unauthorized } from '@/lib/crm-auth';
import { SUPABASE_URL } from '@/lib/supabase-admin';
import { writeAuditLog } from '@/lib/audit';
import { deviceLabel } from '@/lib/login-rules';

/**
 * POST /api/crm/account/sign-out-everywhere   ->   { ok: true }
 *
 * Ends every session of the signed-in person: every phone, computer and browser, this one included (Settings > Security).
 * The ordinary Sign out button only ends the session on the device it is pressed on.
 *
 * The sign-in system does the ending, with the caller's own token, so nobody can do this for anyone else here. Doing it on the server
 * means the record (signout_everywhere) is written only when it really happened. The browser then clears its own copy of the session.
 */
export async function POST(req: NextRequest) {
  const user = await getCrmProfileUser(req);
  if (!user) return unauthorized();
  const auth = req.headers.get('authorization') ?? '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  const publicKey = (process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ?? '').trim();
  if (!token || !publicKey) return NextResponse.json({ error: 'Could not sign out everywhere from here. Reload the CRM and try again.' }, { status: 400 });

  let res: Response;
  try {
    res = await fetch(`${SUPABASE_URL}/auth/v1/logout?scope=global`, { method: 'POST', headers: { apikey: publicKey, Authorization: `Bearer ${token}` }, cache: 'no-store' });
  } catch { return NextResponse.json({ error: 'Could not reach the sign-in system. Nothing was changed.' }, { status: 502 }); }
  if (!res.ok) return NextResponse.json({ error: 'The sign-in system refused. Nothing was changed.' }, { status: 502 });

  await writeAuditLog({ actorId: user.id, action: 'signout_everywhere', targetType: 'login', targetId: user.id, metadata: { device: deviceLabel(req.headers.get('user-agent')) }, req });
  return NextResponse.json({ ok: true });
}
