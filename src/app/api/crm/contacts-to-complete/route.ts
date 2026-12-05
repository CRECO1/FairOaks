import { NextRequest, NextResponse } from 'next/server';
import { getCrmContext, heldClientIds, unauthorized, notFound, dbError } from '@/lib/crm-auth';
import { adminClient } from '@/lib/supabase-admin';

export const dynamic = 'force-dynamic';

/**
 * The "Contacts to complete" list's memory: which cards someone chose to skip. The list itself is ranked in the browser
 * from the contacts that person already has on screen (src/lib/contacts-to-complete.ts), so this route never decides who
 * can see a card; it only remembers "not now" for 90 days, for the whole workspace.
 *
 *   GET                              { skipped: [contact id, …] }   (skips that have not run out)
 *   POST { action: 'skip', id }      skip this card for 90 days
 *   POST { action: 'unskip', id }    put it back on the list
 */
const SKIP_DAYS = 90;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function GET(req: NextRequest) {
  const ctx = await getCrmContext(req);
  if (!ctx) return unauthorized();
  const { data, error } = await adminClient().from('crm_contact_review').select('client_a, expires_at')
    .eq('kind', 'skip').eq('business_unit', ctx.businessUnit ?? 'commercial').limit(5000);
  if (error) return dbError('api/crm/contacts-to-complete', error);
  const now = Date.now();
  return NextResponse.json({ skipped: (data ?? []).filter(r => !r.expires_at || Date.parse(r.expires_at as string) > now).map(r => r.client_a) });
}

export async function POST(req: NextRequest) {
  const ctx = await getCrmContext(req);
  if (!ctx) return unauthorized();
  const body = (await req.json().catch(() => null)) as { action?: string; id?: string } | null;
  const id = String(body?.id ?? '');
  if (!UUID.test(id) || (body?.action !== 'skip' && body?.action !== 'unskip')) return NextResponse.json({ error: 'action and id required' }, { status: 400 });
  const db = adminClient();
  const unit = ctx.businessUnit ?? 'commercial';
  // Only a card of this workspace that this person may see.
  const { data: card } = await db.from('crm_clients').select('id').eq('id', id).eq('business_unit', unit).maybeSingle();
  if (!card || (await heldClientIds(ctx)).has(id)) return notFound();

  const { error: delErr } = await db.from('crm_contact_review').delete().eq('kind', 'skip').eq('client_a', id);
  if (delErr) return dbError('api/crm/contacts-to-complete skip', delErr);
  if (body.action === 'skip') {
    const { error } = await db.from('crm_contact_review').insert({
      kind: 'skip', client_a: id, business_unit: unit, created_by: ctx.userId,
      expires_at: new Date(Date.now() + SKIP_DAYS * 86_400_000).toISOString(),
    });
    if (error && error.code !== '23505') return dbError('api/crm/contacts-to-complete skip', error);
  }
  return NextResponse.json({ ok: true });
}
