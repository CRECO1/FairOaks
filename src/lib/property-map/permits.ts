import { parseStreet, sameStreet, suiteOfAddress, naicsLabel } from './buildings';

/** Businesses with a Texas sales-tax permit at a street address (public Comptroller data, no key). */
const DATASET = 'https://data.texas.gov/resource/jrea-zgmq.json';

export interface Permit { name: string; suite: string; kind: string; since: string | null }

const cache = new Map<string, { at: number; rows: Permit[] }>();
const CACHE_MS = 12 * 3600_000;

const soql = (s: string) => s.replace(/'/g, "''");

export async function permitsAt(address: string, city: string, zip: string): Promise<Permit[]> {
  const target = parseStreet(address);
  const zip5 = zip.match(/\d{5}/)?.[0] ?? '';
  if (!target || (!zip5 && !city)) return [];
  const key = `${target.num}|${target.dir}|${target.core}|${zip5 || city.toUpperCase()}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.rows;

  const place = zip5 ? `outlet_zip_code='${zip5}'` : `upper(outlet_city)='${soql(city.toUpperCase())}'`;
  const url = new URL(DATASET);
  url.searchParams.set('$where', `${place} AND starts_with(outlet_address, '${target.num} ')`);
  url.searchParams.set('$select', 'outlet_name,outlet_address,outlet_naics_code,outlet_first_sales_date');
  url.searchParams.set('$limit', '1000');
  const res = await fetch(url, { signal: AbortSignal.timeout(9000), cache: 'no-store' });
  if (!res.ok) throw new Error(`data.texas.gov ${res.status}`);
  const raw = (await res.json()) as { outlet_name?: string; outlet_address?: string; outlet_naics_code?: string; outlet_first_sales_date?: string }[];

  const seen = new Set<string>();
  const rows: Permit[] = [];
  for (const r of raw) {
    if (!r.outlet_name || !sameStreet(target, parseStreet(r.outlet_address))) continue;
    const suite = suiteOfAddress(r.outlet_address);
    const dedupe = `${r.outlet_name.toUpperCase()}|${suite}`;
    if (seen.has(dedupe)) continue;
    seen.add(dedupe);
    rows.push({ name: r.outlet_name, suite, kind: naicsLabel(r.outlet_naics_code), since: r.outlet_first_sales_date?.slice(0, 4) ?? null });
  }
  // By suite, with the ones that gave no suite number last.
  rows.sort((a, b) => Number(!a.suite) - Number(!b.suite) || a.suite.localeCompare(b.suite, undefined, { numeric: true }) || a.name.localeCompare(b.name));
  if (cache.size > 500) cache.clear();
  cache.set(key, { at: Date.now(), rows });
  return rows;
}
