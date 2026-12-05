import { NextRequest, NextResponse } from 'next/server';
import { randomUUID } from 'crypto';
import { getCrmContext, isAdminRole, unauthorized, dbError, lockedClientIds } from '@/lib/crm-auth';
import { adminClient } from '@/lib/supabase-admin';
import { guardRead, capLimit } from '@/lib/crm-read-guard';
import { buildMatchIndex, findMatches, type MatchContact } from '@/lib/contact-match';

// Master contact list = crm_clients. This route powers contact pickers (e.g. the
// Add-Property "Listing Broker" field) so contacts are LINKED, never duplicated.
const CLIENT_COLS = 'id, first_name, last_name, business_name, brokerage, email, phone, cell_phone, type';

function scopedUnit(req: NextRequest, ctx: { role: string | null; businessUnit: string | null }): string {
  if (isAdminRole(ctx.role)) {
    return req.nextUrl.searchParams.get('business_unit') ?? ctx.businessUnit ?? 'commercial';
  }
  return ctx.businessUnit ?? 'commercial';
}

// GET /api/crm/contacts?q=&limit=  — search the master contact list, scoped to the
// caller's business unit. No q → the most-recently-touched contacts.
export async function GET(req: NextRequest) {
  const ctx = await getCrmContext(req);
  if (!ctx) return unauthorized();
  const guard = await guardRead(req, ctx, 'contacts');
  if (guard.blocked) return guard.blocked;

  const q = (req.nextUrl.searchParams.get('q') ?? '').trim();
  const { limit, tooLarge } = capLimit(req.nextUrl.searchParams.get('limit'), { max: 50, def: 20 });
  if (tooLarge) return NextResponse.json({ error: 'limit may not exceed 50' }, { status: 400 });

  // One contact by id, full row — used to open a card from a place the list isn't loaded yet.
  const id = req.nextUrl.searchParams.get('id');
  if (id) {
    const { data: found, error } = await adminClient().from('crm_clients').select('*').eq('id', id).eq('business_unit', scopedUnit(req, ctx)).maybeSingle();
    if (error) return dbError('api/crm/contacts GET id', error);
    const data = found && ((found.lead_hold && ctx.role !== 'super_admin') || (await lockedClientIds(ctx)).has(found.id)) ? null : found;   // a held lead is the broker's alone
    await guard.recordRows(data ? 1 : 0);
    return NextResponse.json({ contacts: data ? [data] : [] });
  }

  let query = adminClient().from('crm_clients').select(CLIENT_COLS).eq('business_unit', scopedUnit(req, ctx));
  if (ctx.role !== 'super_admin') query = query.not('lead_hold', 'is', true);   // held leads are the broker's alone
  if (q) {
    // Strip PostgREST filter metacharacters so the search term can't break the or() grammar.
    const like = `%${q.replace(/[%,()*]/g, ' ')}%`;
    query = query.or(
      `first_name.ilike.${like},last_name.ilike.${like},business_name.ilike.${like},brokerage.ilike.${like},email.ilike.${like},phone.ilike.${like},cell_phone.ilike.${like}`,
    );
  }
  const { data, error } = await query
    .order('last_touched_at', { ascending: false, nullsFirst: false })
    .limit(limit);
  if (error) return dbError('api/crm/contacts GET', error);
  const locked = await lockedClientIds(ctx);
  const contacts = ((data ?? []) as unknown as { id: string }[]).filter(c => !locked.has(c.id));
  await guard.recordRows(contacts.length);
  return NextResponse.json({ contacts });
}

// POST /api/crm/contacts — create a contact in the master list and return it, so a
// broker read off a flyer that isn't already a contact is added ONCE (no dupes).
//
// "Once" is checked here (2026-12): before adding, the workspace is searched for the same email, the same name and
// company, or the same name and phone (src/lib/contact-match.ts). On a match the card already on file is returned with
// `existing: true` and nothing is added. A match the caller is not allowed to see (a held lead, a locked contact) is
// never returned: the add goes ahead as before, so this cannot be used to find out who is on file.
export async function POST(req: NextRequest) {
  const ctx = await getCrmContext(req);
  if (!ctx) return unauthorized();
  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: 'Invalid request body.' }, { status: 400 });
  }
  const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  const first = str(body.first_name);
  const last = str(body.last_name);
  const business = str(body.business_name);
  if (!first && !last && !business) {
    return NextResponse.json({ error: 'A contact name or company is required.' }, { status: 400 });
  }

  // Several crm_clients columns are NOT NULL with an empty-string DEFAULT
  // (business_name, last_name, cell_phone, brokerage, address, city, state, zip).
  // Sending an explicit null OVERRIDES the default and trips the not-null
  // constraint, so a contact with no company — or no cell phone — used to 500.
  // Only send the optional columns we actually have values for and let the
  // defaults do their job. first_name is NOT NULL with no default, so it always
  // needs a value: a company-only contact gets an empty one.
  const rec: Record<string, unknown> = {
    first_name: first ?? '',
    type: str(body.type) || 'Broker',
    business_unit: scopedUnit(req, ctx),
    agent_id: ctx.userId,
    assigned_agent_ids: [],
    lead_source: str(body.lead_source) || 'Property DB',
    unsubscribe_token: randomUUID(),
  };
  const optional = {
    last_name: last,
    business_name: business,
    email: str(body.email),
    phone: str(body.phone),
    cell_phone: str(body.cell_phone),
  };
  for (const [k, v] of Object.entries(optional)) if (v !== null) rec[k] = v;

  // Already on file? Look only at cards that could match: same email, or same last name / same first name.
  try {
    const unit = rec.business_unit as string;
    const safe = (v: string) => v.replace(/[%,()*\\]/g, ' ').trim();
    const ors: string[] = [];
    if (optional.email) ors.push(`email.ilike.${safe(optional.email)}`);
    if (first && last) ors.push(`and(first_name.ilike.${safe(first)},last_name.ilike.${safe(last)})`);
    if (ors.length) {
      const { data: near } = await adminClient().from('crm_clients')
        .select(`${CLIENT_COLS}, extra_emails, zip, lead_hold`).eq('business_unit', unit).or(ors.join(',')).limit(50);
      const candidate: MatchContact = { first_name: first, last_name: last, business_name: business, email: optional.email, phone: optional.phone, cell_phone: optional.cell_phone };
      const strong = findMatches(candidate, buildMatchIndex((near ?? []) as unknown as (MatchContact & { id: string; lead_hold?: boolean | null })[])).filter(m => m.strong);
      if (strong.length) {
        const locked = await lockedClientIds(ctx);
        const visible = strong.find(m => !locked.has(m.contact.id) && !(m.contact.lead_hold && ctx.role !== 'super_admin'));
        if (visible) {
          const { extra_emails: _e, zip: _z, lead_hold: _h, ...card } = visible.contact as unknown as Record<string, unknown>;
          return NextResponse.json({ contact: card, existing: true, matched_on: visible.kind });
        }
      }
    }
  } catch (e) { console.error('[api/crm/contacts POST] duplicate check', e); }   // the check never blocks an add

  const { data, error } = await adminClient().from('crm_clients').insert(rec).select(CLIENT_COLS).single();
  if (error) return dbError('api/crm/contacts POST', error);
  return NextResponse.json({ contact: data }, { status: 201 });
}
