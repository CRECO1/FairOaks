/**
 * The visitor's city / region / country.
 *
 * Our domains are proxied by Cloudflare, so Vercel's x-vercel-ip-* headers describe the Cloudflare edge node, not the
 * visitor (everyone looked like they were in Dallas, Atlanta, Newark...). Cloudflare's "Add visitor location headers"
 * managed transform sends the visitor's own location in cf-ip*. Those are honoured only when the request really came
 * through Cloudflare (same trust rule as client-ip.ts); otherwise, or if the city header is absent, Vercel's are used.
 */
import { isCloudflareIp } from './client-ip';

interface HeaderGetter { get(name: string): string | null }

export interface VisitorGeo { city: string | null; region: string | null; country: string | null }

/** Header bytes arrive as Latin-1; Cloudflare sends city names as UTF-8 (e.g. São Paulo). */
function utf8(v: string): string {
  if (!/[\u0080-\u00ff]/.test(v) || /[^\u0000-\u00ff]/.test(v)) return v;
  try { return new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(v, c => c.charCodeAt(0))); } catch { return v; }
}

function decode(v: string): string {
  try { return decodeURIComponent(v); } catch { return v; }
}

export function visitorGeo(h: HeaderGetter): VisitorGeo {
  const cfCity = h.get('cf-ipcity')?.trim();
  if (cfCity && isCloudflareIp(h.get('x-real-ip')?.trim())) {
    return { city: utf8(cfCity), region: h.get('cf-region-code')?.trim() || null, country: h.get('cf-ipcountry')?.trim() || null };
  }
  const city = h.get('x-vercel-ip-city');
  return {
    city: city ? decode(city) : null,
    region: h.get('x-vercel-ip-country-region') || null,
    country: h.get('x-vercel-ip-country') || null,
  };
}
