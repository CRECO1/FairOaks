import { NextRequest, NextResponse } from 'next/server';
import { randomUUID } from 'crypto';
import { getCrmContext, isAdminRole, unauthorized, dbError } from '@/lib/crm-auth';
import { adminClient } from '@/lib/supabase-admin';
import { guardRead, capLimit } from '@/lib/crm-read-guard';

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
    const data = found && found.lead_hold && ctx.role !== 'super_admin' ? null : found;   // a held lead is the broker's alone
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
  await guard.recordRows((data ?? []).length);
  return NextResponse.json({ contacts: data ?? [] });
}

// POST /api/crm/contacts — create a contact in the master list and return it, so a
// broker read off a flyer that isn't already a contact is added ONCE (no dupes).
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
    // Street address, so a tenant saved from the property map is found at that building again.
    address: str(body.address),
    city: str(body.city),
    state: str(body.state),
    zip: str(body.zip),
  };
  for (const [k, v] of Object.entries(optional)) if (v !== null) rec[k] = v;

  const { data, error } = await adminClient().from('crm_clients').insert(rec).select(CLIENT_COLS).single();
  if (error) return dbError('api/crm/contacts POST', error);
  return NextResponse.json({ contact: data }, { status: 201 });
}
