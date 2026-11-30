import { NextRequest, NextResponse } from 'next/server';
import { getCrmContext, isAdminRole, unauthorized, dbError } from '@/lib/crm-auth';
import { adminClient } from '@/lib/supabase-admin';

/**
 * Hand edits to a building's tenant list (crm_building_tenants), shared by the whole workspace.
 *   GET  ?building=<key>                          -> { rows }  or  { rows: [], setup_needed: true }
 *   POST { building, name, suite?, hidden }       -> add a business (hidden=false) or mark one as gone (hidden=true)
 *   POST { building, name, suite?, remove: true } -> undo either
 */
const missingTable = (e: { code?: string; message?: string }) => e.code === '42P01' || e.code === 'PGRST205' || /does not exist|schema cache/i.test(e.message || '');
const clean = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

function unitFor(req: NextRequest, ctx: { role: string | null; businessUnit: string | null }) {
  const asked = req.nextUrl.searchParams.get('business_unit');
  return (isAdminRole(ctx.role) && asked) || ctx.businessUnit || 'commercial';
}

export async function GET(req: NextRequest) {
  const ctx = await getCrmContext(req);
  if (!ctx) return unauthorized();
  const building = clean(req.nextUrl.searchParams.get('building'), 200);
  if (!building) return NextResponse.json({ error: 'building required' }, { status: 400 });
  const { data, error } = await adminClient().from('crm_building_tenants')
    .select('name,suite,hidden').eq('business_unit', unitFor(req, ctx)).eq('building_key', building).limit(500);
  if (error) return missingTable(error) ? NextResponse.json({ rows: [], setup_needed: true }) : dbError('api/crm/property-map/edits GET', error);
  return NextResponse.json({ rows: data ?? [] });
}

export async function POST(req: NextRequest) {
  const ctx = await getCrmContext(req);
  if (!ctx) return unauthorized();
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  const building = clean(body?.building, 200), name = clean(body?.name, 160), suite = clean(body?.suite, 20);
  if (!building || !name) return NextResponse.json({ error: 'building and name required' }, { status: 400 });
  const db = adminClient();
  const unit = unitFor(req, ctx);
  const { error } = body?.remove
    ? await db.from('crm_building_tenants').delete().eq('business_unit', unit).eq('building_key', building).eq('name', name).eq('suite', suite)
    : await db.from('crm_building_tenants').upsert(
      { business_unit: unit, building_key: building, name, suite, hidden: body?.hidden === true, updated_by: ctx.userId, updated_at: new Date().toISOString() },
      { onConflict: 'business_unit,building_key,name,suite' });
  if (error) return missingTable(error) ? NextResponse.json({ ok: false, setup_needed: true }) : dbError('api/crm/property-map/edits POST', error);
  return NextResponse.json({ ok: true });
}
