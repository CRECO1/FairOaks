import { NextRequest, NextResponse } from 'next/server';
import { getCrmContext, heldClientIds, unauthorized, notFound } from '@/lib/crm-auth';
import { adminClient } from '@/lib/supabase-admin';
import { containsPhrase, searchTexasEntities, texasEntityDetail } from '@/lib/texas-entity';

export const dynamic = 'force-dynamic';
export const maxDuration = 45;

/**
 * POST /api/crm/contact-lookup { id }: free places to look for a card's missing details. It only SUGGESTS: nothing is
 * written to the card. The person picks what looks right and saves it themselves.
 *
 *  1. The CRM's own property records: a phone or a person's name typed on a property this card owns or lists.
 *  2. The Texas Comptroller's public business records (src/lib/texas-entity.ts): the registered agent and the officers or
 *     members behind a company name. Free, no login, public record. Only the company name is sent, and only when asked.
 *
 * Answer: { suggestions: [{ field: 'phone' | 'person', value, source }], entity?: {...}, tried: {...} }
 */
type Suggestion = { field: 'phone' | 'person'; value: string; source: string };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PLACEHOLDER = /^(not ?available|unavailable|not ?provided|unknown|n\/?a|none|tbd|brochure ?request)$/i;
const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
const digits = (v: string) => v.replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');

export async function POST(req: NextRequest) {
  const ctx = await getCrmContext(req);
  if (!ctx) return unauthorized();
  const body = (await req.json().catch(() => null)) as { id?: string } | null;
  const id = String(body?.id ?? '');
  if (!UUID.test(id)) return NextResponse.json({ error: 'id required' }, { status: 400 });
  const db = adminClient();
  const unit = ctx.businessUnit ?? 'commercial';
  const { data: card } = await db.from('crm_clients').select('id, business_name, city, phone, cell_phone').eq('id', id).eq('business_unit', unit).maybeSingle();
  if (!card || (await heldClientIds(ctx)).has(id)) return notFound();

  const suggestions: Suggestion[] = [];
  const have = new Set([text(card.phone), text(card.cell_phone)].map(digits).filter(Boolean));
  const add = (s: Suggestion) => {
    if (!s.value || PLACEHOLDER.test(s.value)) return;
    if (s.field === 'phone') { const d = digits(s.value); if (d.length < 10 || have.has(d)) return; have.add(d); }
    if (!suggestions.some(x => x.field === s.field && x.value.toLowerCase() === s.value.toLowerCase())) suggestions.push(s);
  };

  // 1. Property records in the CRM.
  const { data: props } = await db.from('crm_prospective_properties')
    .select('name, address, owner_client_id, contact_id, owner_phone, owner_contact, listing_agent_phone, listing_agent_name')
    .eq('business_unit', unit).or(`owner_client_id.eq.${id},contact_id.eq.${id}`).limit(60);
  for (const p of props ?? []) {
    const where = text(p.address) || text(p.name) || 'a property';
    if (p.owner_client_id === id) {
      add({ field: 'phone', value: text(p.owner_phone), source: `Owner phone on the property record for ${where}` });
      add({ field: 'person', value: text(p.owner_contact), source: `Owner contact on the property record for ${where}` });
    }
    if (p.contact_id === id) {
      add({ field: 'phone', value: text(p.listing_agent_phone), source: `Listing agent phone on the property record for ${where}` });
      add({ field: 'person', value: text(p.listing_agent_name), source: `Listing agent on the property record for ${where}` });
    }
  }

  // 2. Texas state business records, for a company name.
  const company = text(card.business_name);
  let entity: Record<string, unknown> | null = null;
  let stateTried: 'no-company' | 'not-found' | 'found' | 'several' = 'no-company';
  if (company && !PLACEHOLDER.test(company)) {
    const matches = await searchTexasEntities(company).catch(() => []);
    const exact = matches.filter(m => containsPhrase(m.name, company));
    // Several companies with the same words in the name: say so rather than guess which one this is.
    const pick = exact.length === 1 ? exact[0] : exact.find(m => text(card.city) && m.address.toUpperCase().includes(text(card.city).toUpperCase())) ?? (exact.length === 1 ? exact[0] : null);
    stateTried = pick ? 'found' : exact.length > 1 ? 'several' : 'not-found';
    if (pick) {
      const d = await texasEntityDetail(pick.taxpayer_number, pick).catch(() => null);
      entity = {
        name: d?.name || pick.name, status: pick.status, formed: pick.formed, address: d?.address || pick.address,
        registered_agent: d?.registered_agent ?? null, report_year: d?.report_year ?? null,
        officers: (d?.officers ?? []).slice(0, 8),
      };
      for (const o of d?.officers ?? []) add({ field: 'person', value: [o.name, o.title].filter(Boolean).join(', '), source: `Texas state record for ${d?.name || pick.name}${d?.report_year ? ` (${d.report_year} report)` : ''}` });
      if (d?.registered_agent) add({ field: 'person', value: `${d.registered_agent}, registered agent`, source: `Texas state record for ${d.name || pick.name}` });
    } else if (exact.length > 1) {
      entity = { several: exact.slice(0, 5).map(m => ({ name: m.name, address: m.address, status: m.status })) };
    }
  }
  return NextResponse.json({ suggestions, entity, tried: { properties: (props ?? []).length, state: stateTried } });
}
