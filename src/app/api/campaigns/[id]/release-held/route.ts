import { NextRequest, NextResponse } from 'next/server';
import { getCrmContext, assertOwnsResource, isSuperAdminRole, unauthorized, forbidden, notFound, dbError } from '@/lib/crm-auth';
import { adminClient } from '@/lib/supabase-admin';
import { writeAuditLog } from '@/lib/audit';
import { EMAIL_OK_TAG, isHeldBack } from '@/lib/campaign-delivery';

export const dynamic = 'force-dynamic';

/**
 * POST /api/campaigns/[id]/release-held   { clientIds: string[] }
 *
 * "Address is good, send" for a recipient the campaign sender held back (a risky, never-mailed address, or a domain that
 * could not receive email). It does NOT send anything itself: it puts the person back in line, and the scheduled sender
 * mails them on its next run (every 15 minutes) with all its usual checks, including the domain check.
 *
 * For each person it: confirms their NEWEST send on this campaign really was a hold (so this can never be used to mail
 * someone again), refuses anyone unsubscribed, tags the contact "Email OK" (the risky-address hold reads that tag as a
 * vouched-for address), and re-arms the enrollment for now. A finished one-time campaign is set back to active so the
 * sender picks it up; it completes itself again once the queue is empty.
 *
 * Broker only, like adding recipients to a live campaign.
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const ctx = await getCrmContext(req);
  if (!ctx) return unauthorized();
  if (!isSuperAdminRole(ctx.role)) return forbidden('Only the broker can release a held-back recipient.');
  const { id } = await params;
  const campaign = await assertOwnsResource('crm_campaigns', id, ctx) as { id: string; status?: string | null; business_unit?: string | null } | null;
  if (!campaign) return notFound('Campaign not found');

  const body = await req.json().catch(() => null) as { clientIds?: unknown } | null;
  const clientIds = [...new Set((Array.isArray(body?.clientIds) ? body!.clientIds : []).filter((x): x is string => typeof x === 'string' && /^[0-9a-f-]{36}$/i.test(x)))];
  if (!clientIds.length) return NextResponse.json({ error: 'clientIds is required' }, { status: 400 });
  if (clientIds.length > 100) return NextResponse.json({ error: 'Release at most 100 people at a time' }, { status: 400 });

  const db = adminClient();
  const { data: camp, error: cErr } = await db.from('crm_campaigns').select('id, name, type, status, frequency, business_unit').eq('id', id).maybeSingle();
  if (cErr) return dbError('api/campaigns/release-held campaign', cErr);
  if (!camp) return notFound('Campaign not found');
  if (camp.type !== 'email') return NextResponse.json({ error: 'Only email campaigns hold recipients back' }, { status: 400 });
  if (camp.status !== 'active' && camp.status !== 'completed') {
    return NextResponse.json({ error: 'This campaign is not live. Activate it first; held-back people are looked at again when it sends.' }, { status: 409 });
  }

  // Newest send per person on this campaign.
  const { data: sends, error: sErr } = await db.from('crm_campaign_sends')
    .select('client_id, enrollment_id, status, error_message, sent_at')
    .eq('campaign_id', id).in('client_id', clientIds).order('sent_at', { ascending: false }).order('id', { ascending: false });
  if (sErr) return dbError('api/campaigns/release-held sends', sErr);
  const newest = new Map<string, { enrollment_id: string | null; status: string; error_message: string | null }>();
  for (const s of sends ?? []) if (!newest.has(s.client_id as string)) newest.set(s.client_id as string, s as never);

  const { data: people, error: pErr } = await db.from('crm_clients').select('id, email, tags, unsubscribed_at, business_unit').in('id', clientIds);
  if (pErr) return dbError('api/campaigns/release-held contacts', pErr);
  const byId = new Map((people ?? []).map(p => [p.id as string, p]));

  const released: string[] = [];
  const refused: { clientId: string; why: string }[] = [];
  const now = new Date().toISOString();
  for (const cid of clientIds) {
    const person = byId.get(cid);
    const last = newest.get(cid);
    if (!person || person.business_unit !== camp.business_unit) { refused.push({ clientId: cid, why: 'not a recipient of this campaign' }); continue; }
    if (!last || !isHeldBack(last)) { refused.push({ clientId: cid, why: 'not held back on this campaign' }); continue; }
    if (person.unsubscribed_at) { refused.push({ clientId: cid, why: 'unsubscribed or bounced' }); continue; }
    if (!String(person.email ?? '').includes('@')) { refused.push({ clientId: cid, why: 'no email address' }); continue; }
    if (!last.enrollment_id) { refused.push({ clientId: cid, why: 'no enrollment on file' }); continue; }

    const tags = Array.isArray(person.tags) ? (person.tags as string[]) : [];
    if (!tags.includes(EMAIL_OK_TAG)) {
      const { error } = await db.from('crm_clients').update({ tags: [...tags, EMAIL_OK_TAG] }).eq('id', cid);
      if (error) { refused.push({ clientId: cid, why: 'could not be tagged' }); continue; }
    }
    const { error: eErr } = await db.from('crm_campaign_enrollments')
      .update({ active: true, next_send_at: now }).eq('id', last.enrollment_id).eq('campaign_id', id).eq('client_id', cid);
    if (eErr) { refused.push({ clientId: cid, why: 'could not be put back in line' }); continue; }
    released.push(cid);
  }

  // A finished one-time campaign has to be live again for the sender to pick these up.
  let reopened = false;
  if (released.length && camp.status === 'completed') {
    const { error } = await db.from('crm_campaigns').update({ status: 'active' }).eq('id', id).eq('status', 'completed');
    if (error) return dbError('api/campaigns/release-held reopen', error);
    reopened = true;
  }

  if (released.length) {
    await writeAuditLog({
      actorId: ctx.userId, action: 'campaign_release_held', targetType: 'crm_campaigns', targetId: id,
      metadata: { campaign: camp.name, released: released.length, clientIds: released, reopened, businessUnit: camp.business_unit }, req,
    }).catch(() => {});
  }
  return NextResponse.json({ ok: true, released: released.length, refused, reopened });
}
