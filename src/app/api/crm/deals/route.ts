import { notifyTeammates } from '@/lib/teammate-notify';
import { NextRequest, NextResponse } from 'next/server';
import { getCrmContext, assertOwnsResource, unauthorized, notFound, isAdminRole, heldClientIds, ownDealsOnly } from '@/lib/crm-auth';
import { assertCanAccessListing } from '@/lib/listing-files-access';
import { adminClient } from '@/lib/supabase-admin';
import { guardRead, capLimit } from '@/lib/crm-read-guard';
import { chicagoToday } from '@/lib/chicago-time';

// Deals (crm_deals) for the property-workspace "Deals" tab: list the deals at a
// listing, create a deal pre-linked to a property, and link/unlink an existing
// deal. Scoped to the caller's business_unit (admins bypass).

/** Mirrors the crm_deals_representation_side_check constraint. */
const REPRESENTATION_SIDES = ['buyer', 'tenant', 'seller', 'landlord', 'intermediary', 'unknown'];

const DEAL_COLS =
  'id, client, client_email, client_phone, client_id, type, property, value, stage, agent_id, assigned_agent_ids, listing_id, business_unit, representation_side, created_at, last_touch';

export async function GET(req: NextRequest) {
  const ctx = await getCrmContext(req);
  if (!ctx) return unauthorized();
  const guard = await guardRead(req, ctx, 'deals');
  if (guard.blocked) return guard.blocked;
  const { limit, tooLarge } = capLimit(req.nextUrl.searchParams.get('limit'), { max: 200, def: 200 });
  if (tooLarge) return NextResponse.json({ error: 'limit may not exceed 200' }, { status: 400 });
  const listingId = req.nextUrl.searchParams.get('listing_id');
  const supabase = adminClient();
  let q = supabase.from('crm_deals').select(DEAL_COLS).order('last_touch', { ascending: false }).limit(limit);
  if (!isAdminRole(ctx.role)) q = q.eq('business_unit', ctx.businessUnit);
  // Restricted deals: owner, assigned agents and super_admin only.
  if (ctx.role !== 'super_admin') q = q.or(`is_restricted.eq.false,agent_id.eq.${ctx.userId},assigned_agent_ids.cs.{${ctx.userId}}`);
  // An ordinary agent sees only deals they own or were added to — the same rule the database applies to crm_deals itself.
  if (!isAdminRole(ctx.role) || (ctx.role !== 'super_admin' && await ownDealsOnly(ctx.userId))) q = q.or(`agent_id.eq.${ctx.userId},assigned_agent_ids.cs.{${ctx.userId}}`);
  if (listingId) {
    if (!(await assertCanAccessListing(listingId, ctx))) return notFound('Listing not found');
    q = q.eq('listing_id', listingId);
  }
  const { data, error } = await q;
  if (error) { console.error('[api/deals] GET', error); return NextResponse.json({ error: 'Internal error' }, { status: 500 }); }
  // A deal on a contact still on new-lead hold is the broker's alone (this service-key read skips the database rule).
  const held = await heldClientIds(ctx);
  const deals = (data ?? []).filter(d => !d.client_id || !held.has(d.client_id as string));
  await guard.recordRows(deals.length);
  return NextResponse.json({ deals });
}

export async function POST(req: NextRequest) {
  const ctx = await getCrmContext(req);
  if (!ctx) return unauthorized();
  const b = await req.json().catch(() => ({}));
  if (!b.client || !String(b.client).trim()) return NextResponse.json({ error: 'client required' }, { status: 400 });
  const supabase = adminClient();
  if (b.listing_id && !(await assertCanAccessListing(b.listing_id, ctx))) return notFound('Listing not found');
  const DEAL_STAGES = ['Prospect', 'Active', 'LOI', 'In Contract', 'Closed', 'Lost'];
  const DEAL_TYPES = ['Buyer Purchase', 'Tenant Lease', 'Seller Listing', 'Landlord Listing'];
  if (b.stage && !DEAL_STAGES.includes(b.stage)) return NextResponse.json({ error: 'invalid stage' }, { status: 400 });
  if (b.type && !DEAL_TYPES.includes(b.type)) return NextResponse.json({ error: 'invalid type' }, { status: 400 });
  if (b.client_id && !(await assertOwnsResource('crm_clients', String(b.client_id), ctx))) return notFound('Client not found');
  const unit = isAdminRole(ctx.role) ? (b.business_unit || ctx.businessUnit || 'commercial') : (ctx.businessUnit ?? 'commercial');
  const row = {
    client: String(b.client).trim(),
    client_email: b.client_email || null,
    client_phone: b.client_phone || null,
    client_id: b.client_id || null,
    type: b.type || 'Tenant Lease',
    property: b.property || '',
    value: b.value != null && b.value !== '' ? Number(b.value) : 0,
    stage: b.stage || 'Prospect',
    // Only the account owner (super_admin) may create a deal owned by someone else.
    agent_id: ctx.role === 'super_admin' ? (b.agent_id || ctx.userId) : ctx.userId,
    listing_id: b.listing_id || null,
    business_unit: unit,
    last_touch: chicagoToday(),
  };
  const { data, error } = await supabase.from('crm_deals').insert([row]).select(DEAL_COLS).single();
  if (error) { console.error('[api/deals] POST', error); return NextResponse.json({ error: 'Internal error' }, { status: 500 }); }
  // A deal created FOR someone else is an assignment: bell + phone alert + email, same as reassigning it from the deal card.
  if (data?.id && data.agent_id && data.agent_id !== ctx.userId) {
    await notifyTeammates({
      kind: 'assignment', recipientIds: [data.agent_id as string], actorId: ctx.userId, entityType: 'deal', entityId: data.id as string,
      entityLabel: [data.client, data.property].filter(Boolean).join(' — ') || 'a deal', allowedIds: [data.agent_id as string],
    }).catch(e => console.error('[api/deals] notify', e));
  }
  return NextResponse.json({ deal: data });
}

export async function PATCH(req: NextRequest) {
  const ctx = await getCrmContext(req);
  if (!ctx) return unauthorized();
  const id = req.nextUrl.searchParams.get('id');
  if (!id) return NextResponse.json({ error: 'id required' }, { status: 400 });
  if (!(await assertOwnsResource('crm_deals', id, ctx))) return notFound('Deal not found');
  const b = await req.json().catch(() => ({}));
  const patch: Record<string, unknown> = {};
  if ('listing_id' in b) {
    if (b.listing_id && !(await assertCanAccessListing(b.listing_id, ctx))) return notFound('Listing not found');
    patch.listing_id = b.listing_id || null;
  }
  if (typeof b.stage === 'string') patch.stage = b.stage;
  // Which side of the deal we act for. Set by the agent from the deal header or the
  // form-fill review screen; form auto-fill will not map party fields without it.
  if (typeof b.representation_side === 'string') {
    if (!REPRESENTATION_SIDES.includes(b.representation_side)) {
      return NextResponse.json({ error: 'invalid representation_side' }, { status: 400 });
    }
    patch.representation_side = b.representation_side;
  }
  if (Object.keys(patch).length === 0) return NextResponse.json({ error: 'nothing to update' }, { status: 400 });
  patch.last_touch = chicagoToday();
  const supabase = adminClient();
  const { data, error } = await supabase.from('crm_deals').update(patch).eq('id', id).select(DEAL_COLS).single();
  if (error) { console.error('[api/deals] PATCH', error); return NextResponse.json({ error: 'Internal error' }, { status: 500 }); }
  return NextResponse.json({ deal: data });
}
