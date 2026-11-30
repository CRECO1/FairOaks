import { NextRequest, NextResponse } from 'next/server';
import { getCrmContext, unauthorized, notFound, dbError, assertOwnsResource } from '@/lib/crm-auth';
import { adminClient } from '@/lib/supabase-admin';
import { guardRead } from '@/lib/crm-read-guard';
import { parseStreet, sameStreet, suiteOfAddress } from '@/lib/property-map/buildings';
import { permitsAt, type Permit } from '@/lib/property-map/permits';

/**
 * Who is at this building?  GET ?id=<property id>
 *
 *  - permits:  Texas Comptroller "Active Sales Tax Permit Holders" (public, free). Only businesses that
 *              collect sales tax appear, so offices and medical are often missing and a closed business can linger.
 *  - contacts: CRM contacts whose address is this building (same workspace; held leads stay the broker's).
 *  - edits:    what agents added or removed by hand (crm_building_tenants). Until that table exists the
 *              answer says edits_setup_needed and the page keeps edits on the agent's own device.
 */
const UUID = /^[0-9a-f-]{36}$/i;

export async function GET(req: NextRequest) {
  const ctx = await getCrmContext(req);
  if (!ctx) return unauthorized();
  const guard = await guardRead(req, ctx, 'contacts');
  if (guard.blocked) return guard.blocked;

  const id = req.nextUrl.searchParams.get('id') ?? '';
  if (!UUID.test(id) || !(await assertOwnsResource('crm_prospective_properties', id, ctx))) return notFound();
  const db = adminClient();
  const { data: prop, error } = await db.from('crm_prospective_properties').select('address,city,zip,state,business_unit').eq('id', id).maybeSingle();
  if (error) return dbError('api/crm/property-map/tenants', error);
  if (!prop) return notFound();

  const address = String(prop.address ?? ''), city = String(prop.city ?? ''), zip = String(prop.zip ?? '');
  const target = parseStreet(address);
  const inTexas = !prop.state || /^(tx|texas)$/i.test(String(prop.state).trim());

  let permits: Permit[] = [];
  let permitsError = false;
  const contactsQuery = async () => {
    if (!target || (!city && !zip)) return [];
    let q = db.from('crm_clients')
      .select('id,first_name,last_name,business_name,type,phone,cell_phone,email,address,city,zip')
      .eq('business_unit', prop.business_unit).like('address', `${target.num} %`).limit(300);
    if (ctx.role !== 'super_admin') q = q.not('lead_hold', 'is', true);
    const { data, error: e } = await q;
    if (e) { console.error('[property-map] contacts', e.message); return []; }
    const here = (c: { city?: string | null; zip?: string | null }) =>
      (zip && c.zip && c.zip.slice(0, 5) === zip.slice(0, 5)) || (city && c.city && c.city.trim().toUpperCase() === city.trim().toUpperCase());
    return (data ?? []).filter(c => here(c) && sameStreet(target, parseStreet(c.address))).map(c => ({
      id: c.id as string,
      name: c.business_name || `${c.first_name ?? ''} ${c.last_name ?? ''}`.trim() || c.email || 'Unnamed contact',
      person: c.business_name ? `${c.first_name ?? ''} ${c.last_name ?? ''}`.trim() : '',
      type: c.type ?? '',
      phone: c.phone || c.cell_phone || '',
      suite: suiteOfAddress(c.address),
    }));
  };

  const [contacts] = await Promise.all([
    contactsQuery(),
    inTexas ? permitsAt(address, city, zip).then(r => { permits = r; }).catch(e => { permitsError = true; console.error('[property-map] permits', e.message); }) : Promise.resolve(),
  ]);

  await guard.recordRows(contacts.length);
  return NextResponse.json({ permits, contacts, permits_error: permitsError, searchable: !!target });
}
