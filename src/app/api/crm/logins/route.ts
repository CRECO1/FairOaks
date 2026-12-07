import { NextRequest, NextResponse } from 'next/server';
import { getCrmSuperAdmin, forbidden, dbError } from '@/lib/crm-auth';
import { adminClient } from '@/lib/supabase-admin';

/**
 * GET /api/crm/logins   ->   { logins: [...] }      Account owner only.
 *
 * Every login in the sign-in system, whether or not it has a CRM profile, for the owner's team screen: who it is, its role, when its
 * password was last typed, and whether it is paused. (A profile is not proof a login exists and a login is not proof of a profile:
 * a blocked former login has no profile at all, and it is exactly the kind the owner should be able to see.)
 *
 * `passwordTypedAt` is the last time a password was entered, NOT the last time the CRM was used: a session lasts until someone signs
 * out, so a person who uses the CRM every day can show a date months old. The screen labels it that way.
 */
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

  const now = Date.now();
  const logins = users.map(u => {
    const p = byId.get(u.id);
    const until = u.banned_until ? Date.parse(u.banned_until) : NaN;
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
    };
  }).sort((a, b) => Number(b.hasProfile) - Number(a.hasProfile) || a.email.localeCompare(b.email));

  return NextResponse.json({ logins }, { headers: { 'Cache-Control': 'no-store' } });
}
