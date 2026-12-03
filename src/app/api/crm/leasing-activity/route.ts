import { NextRequest, NextResponse } from 'next/server';
import { getCrmContext, unauthorized, notFound, isAdminRole, heldClientIds } from '@/lib/crm-auth';
import { assertCanSeeRentRoll } from '@/lib/listing-files-access';
import { adminClient } from '@/lib/supabase-admin';
import { buildLeasingActivity, type TenantRow } from '@/lib/leasing-activity';
import { toXlsx, summarize, marketingLines, industryGroups, stageOf, prospectName, prospectNote, type Interest } from '@/lib/leasing-activity-xlsx';
import { buildInquiries, buildTargeted, buildFunnel } from '@/lib/listing-inquiries';
import { listingProspects, callsForProspects } from '@/lib/listing-prospects';
import { syncLeasingLeads } from '@/lib/leasing-leads';
import { loadPropertyPerformance, websiteLine, type PerfListing } from '@/lib/property-performance';

export const maxDuration = 60;

// Leasing Activity report for a property — the owner/developer's weekly sheet as a
// living document. GET → JSON for the property-card tab; GET ?format=xlsx → the sheet
// in the owner's own layout (Headwall template: green/gold bands, same 14 columns),
// plus a Marketing Activity sheet. POST { listing_id, report_fund } edits the header.

async function load(listingId: string) {
  const db = adminClient();
  const [{ data: listing }, { data: rows }] = await Promise.all([
    db.from('crm_listings').select('id, name, address, web_paths, lead_keywords, report_fund, listing_agent_id, co_agent_id').eq('id', listingId).single(),
    db.from('crm_property_tenants').select('*').eq('listing_id', listingId),
  ]);
  const agentIds = [listing?.listing_agent_id, listing?.co_agent_id].filter(Boolean) as string[];
  const { data: agents } = agentIds.length
    ? await db.from('crm_profiles').select('id, first_name, last_name').in('id', agentIds)
    : { data: [] as { id: string; first_name: string | null; last_name: string | null }[] };
  const agent = agentIds.map(id => agents?.find(a => a.id === id)).filter(Boolean)
    .map(a => `${a!.first_name ?? ''} ${a!.last_name ?? ''}`.trim()).join(' / ');
  return { db, listing, sections: buildLeasingActivity((rows ?? []) as TenantRow[]), agent };
}

export async function GET(req: NextRequest) {
  const ctx = await getCrmContext(req);
  if (!ctx) return unauthorized();
  const listingId = req.nextUrl.searchParams.get('listing_id');
  if (!listingId) return NextResponse.json({ error: 'listing_id required' }, { status: 400 });
  if (!(await assertCanSeeRentRoll(listingId, ctx))) return notFound('Listing not found');
  // New leads (website inquiries, email replies, calls/texts, deals) land on the report
  // first, so the tab and the download are always current. Throttled to 10 minutes.
  const synced = await syncLeasingLeads(adminClient(), listingId, { userId: ctx.userId, admin: isAdminRole(ctx.role) }, { force: req.nextUrl.searchParams.get('sync') === '1' })
    .catch(e => { console.error('[leasing-activity] lead sync', e); return null; });
  const { db, listing, sections, agent } = await load(listingId);
  if (!listing) return notFound('Listing not found');
  const everyone = await listingProspects(db, listingId);
  const held = await heldClientIds(ctx);   // new leads on hold are the broker's alone
  const marketing = { ...everyone, prospects: everyone.prospects.filter(p => !held.has(p.client_id)) };
  const calls = await callsForProspects(db, marketing.prospects.map(p => p.client_id));
  const header = { property: listing.name as string, fund: (listing.report_fund as string | null) ?? '', agent };
  // How the property's web pages did — a third line beside email and calls. Never blocks the report.
  const web = await Promise.all([
    loadPropertyPerformance(db, [listing as unknown as PerfListing], 30, false),
    loadPropertyPerformance(db, [listing as unknown as PerfListing], 7, false),
  ]).then(([m, w]) => websiteLine(m.get(listingId), w.get(listingId))).catch(() => null);

  // Interest from #-tagged inquiries: counts only (no names), same access rules as the property's own list.
  const interest: Interest | null = await (async () => {
    const inq = await buildInquiries(ctx, listingId); if (!inq.ok) return null;
    const tg = await buildTargeted(ctx, listingId); const f = await buildFunnel(ctx, listingId, inq.items, tg.total);
    const weekAgo = Date.now() - 7 * 86_400_000;
    const people = inq.items.filter(i => i.via !== 'deal' && i.via !== 'task');
    return { asked: f.asked, askedWeek: people.filter(i => i.last_at && Date.parse(i.last_at) >= weekAgo).length, followedUp: f.followedUp, targeted: f.targeted, deals: f.deals };
  })().catch(() => null);

  if (req.nextUrl.searchParams.get('format') !== 'xlsx') {
    const ind = industryGroups(marketing);
    const industries = {
      total: ind.total,
      groups: ind.groups.map(g => ({
        industry: g.industry, total: g.total, counts: g.counts,
        rows: g.people.map(p => ({ id: p.client_id, name: prospectName(p), status: stageOf(p), date: p.lastOpen ?? p.lastSent, note: prospectNote(p) })),
      })),
    };
    return NextResponse.json({ header, sections, industries, marketing: { ...summarize(marketing), calls, lines: { ...marketingLines(marketing, calls), website: web } }, interest, synced });
  }
  const buf = await toXlsx(header, sections, marketing, calls, web, interest);
  const stamp = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Chicago' }).replace(/-/g, '');
  const file = `${stamp} Leasing Activity Report - ${header.property}`.replace(/[^\w .-]+/g, '-') + '.xlsx';
  return new NextResponse(Buffer.from(buf), {
    headers: {
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': `attachment; filename="${file}"`,
      'Cache-Control': 'no-store',
    },
  });
}

export async function POST(req: NextRequest) {
  const ctx = await getCrmContext(req);
  if (!ctx) return unauthorized();
  const body = await req.json().catch(() => ({}));
  const listingId = String(body.listing_id ?? '');
  if (!listingId || !(await assertCanSeeRentRoll(listingId, ctx))) return notFound('Listing not found');
  const fund = typeof body.report_fund === 'string' ? body.report_fund.trim().slice(0, 80) || null : null;
  const { error } = await adminClient().from('crm_listings').update({ report_fund: fund }).eq('id', listingId);
  if (error) return NextResponse.json({ error: 'Could not save' }, { status: 500 });
  return NextResponse.json({ ok: true, report_fund: fund });
}

