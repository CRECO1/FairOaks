/**
 * Where a street address actually is: the State of Texas 911 address points (TxGIO StratMap, public, no
 * key), which sit on the building or its lot rather than at a spot interpolated along the road.
 * Matched strictly on house number AND street name, so a miss keeps the old pin.
 */
import { parseStreet, sameStreet, type Street } from './buildings';
import { km, median, inTexas } from '../broker-ingest/geocode-util';

const BASE = 'https://feature.geographic.texas.gov/arcgis/rest/services';
const POINTS = `${BASE}/Address_Points/stratmap_address_points_48_most_recent/MapServer/0/query`;

export interface Pt { lat: number; lng: number }
export interface Located extends Pt { source: 'address' }
export interface LocateRow { address?: string | null; city?: string | null; zip?: string | null }

/** How far a correction may move an existing pin. Beyond this it is more likely a different place. */
const MAX_MOVE_KM = 2.5;

/**
 * One building out of several same-address points (suites, a repeated address across town).
 * With a current pin: the group nearest to it. Without one: only if they all agree.
 */
export function pickPoint(points: Pt[], near: Pt | null): Pt | null {
  const usable = points.filter(inTexas);
  if (!usable.length) return null;
  let anchor = usable[0];
  if (near) {
    anchor = usable.reduce((best, p) => (km(p, near) < km(best, near) ? p : best), anchor);
    if (km(anchor, near) > MAX_MOVE_KM) return null;
  } else if (usable.some(p => km(p, anchor) > 0.5)) return null;
  const group = usable.filter(p => km(p, anchor) <= 0.15);
  return { lat: median(group.map(p => p.lat)), lng: median(group.map(p => p.lng)) };
}

interface Feature { attributes: Record<string, string | null>; geometry?: { x?: number; y?: number } }

async function query(url: string, params: Record<string, string>): Promise<Feature[]> {
  const u = new URL(url);
  for (const [k, v] of Object.entries({ f: 'json', inSR: '4326', outSR: '4326', resultRecordCount: '200', ...params })) u.searchParams.set(k, v);
  const res = await fetch(u, { signal: AbortSignal.timeout(20000), cache: 'no-store' });
  if (!res.ok) throw new Error(`TxGIO ${res.status}`);
  const body = (await res.json()) as { features?: Feature[]; error?: { message?: string } };
  if (body.error) throw new Error(`TxGIO ${body.error.message}`);
  return body.features ?? [];
}

/** Narrow the search to around the current pin, else to the zip code or town. Null = nothing to narrow by. */
function area(row: LocateRow, near: Pt | null, zipField: string, cityField: string): { where: string; geo: Record<string, string> } | null {
  if (near) {
    const d = 0.025;
    return { where: '', geo: { geometry: `${near.lng - d},${near.lat - d},${near.lng + d},${near.lat + d}`, geometryType: 'esriGeometryEnvelope' } };
  }
  const zip = row.zip?.match(/\d{5}/)?.[0];
  if (zip) return { where: ` AND ${zipField}='${zip}'`, geo: {} };
  const city = (row.city || '').trim().toUpperCase().replace(/'/g, "''");
  return city ? { where: ` AND UPPER(${cityField})='${city}'`, geo: {} } : null;
}

export async function locate(row: LocateRow, near: Pt | null): Promise<Located | null> {
  const target = parseStreet(row.address);
  if (!target) return null;
  const matches = (full: string | null | undefined): boolean => sameStreet(target, parseStreet(full) as Street | null);

  const pa = area(row, near, 'post_code', 'post_comm');
  if (!pa) return null;
  const points = await query(POINTS, { where: `add_number='${target.num}'${pa.where}`, outFields: 'full_addr', ...pa.geo });
  const hit = pickPoint(points.filter(f => matches(f.attributes.full_addr) && f.geometry).map(f => ({ lat: f.geometry!.y!, lng: f.geometry!.x! })), near);
  return hit ? { ...hit, source: 'address' } : null;
}
