import { NextRequest, NextResponse } from 'next/server';
import { getCrmContext, unauthorized, notFound, isAdminRole, assertOwnsResource, heldClientIds } from '@/lib/crm-auth';
import { assertCanSeeRentRoll } from '@/lib/listing-files-access';
import { adminClient } from '@/lib/supabase-admin';
import { listingProspects, campaignProspects } from '@/lib/listing-prospects';

// Email Prospects for a property (Rent Roll tab) — see lib/listing-prospects.ts.
// Access mirrors the Rent Roll tab it sits in.
// New leads on hold are the broker's alone: leave them out of the rows anyone else gets.
async function withoutHeld<T extends { prospects: { client_id: string }[] }>(r: T, ctx: { role: string | null }): Promise<T> {
  const held = await heldClientIds(ctx as Parameters<typeof heldClientIds>[0]);
  return { ...r, prospects: r.prospects.filter(p => !held.has(p.client_id)) };
}

export async function GET(req: NextRequest) {
  const ctx = await getCrmContext(req);
  if (!ctx) return unauthorized();
  // Campaign view (the Call Queue): one campaign, or 'all' = every campaign that sent in the last 90 days.
  const campaignId = req.nextUrl.searchParams.get('campaign_id');
  if (campaignId) {
    const unit = isAdminRole(ctx.role) ? (req.nextUrl.searchParams.get('unit') ?? ctx.businessUnit ?? 'commercial') : (ctx.businessUnit ?? 'commercial');
    if (campaignId !== 'all' && !(await assertOwnsResource('crm_campaigns', campaignId, ctx))) return notFound('Campaign not found');
    return NextResponse.json(await withoutHeld(await campaignProspects(adminClient(), unit, campaignId), ctx));
  }
  const listingId = req.nextUrl.searchParams.get('listing_id');
  if (!listingId) return NextResponse.json({ error: 'listing_id or campaign_id required' }, { status: 400 });
  if (!(await assertCanSeeRentRoll(listingId, ctx))) return notFound('Listing not found');
  return NextResponse.json(await withoutHeld(await listingProspects(adminClient(), listingId), ctx));
}
