/**
 * Recover a missing street address for a broker listing.
 *
 * Brokerage blasts (Stream, DH/Crexi) often keep the street address only inside the flyer graphics, which are
 * HOSTED images (linked, not attached) and so never reached the extraction pass. Two recovery steps, cheapest first:
 *   1. the agents' "contact" mailto links, whose subject is often the address ("4520 - 4522 Prologis Macro Drive");
 *   2. one small vision call over the hosted flyer images, asking ONLY whether a street address is printed there.
 * A cross-street ("Potranco & FM 1957") is never an address. A recovered address always carries a note
 * telling the agent to verify it, because a flyer can show a neighbour's address too.
 */

import Anthropic from '@anthropic-ai/sdk';
import { MODEL } from './extract';
import { fetchHostedImages } from './gmail';
import type { FetchedEmail, GmailImage } from './types';

/** A street address: number (or range) + street words + a street-type word. */
const STREET_RE =
  /\b\d{2,6}(?:\s*[-–]\s*\d{1,6})?\s+(?:[NSEW]\.?\s+|North\s+|South\s+|East\s+|West\s+)?(?:[A-Z][\w.'’-]*\s+){0,4}?(?:Rd|Road|St|Street|Dr|Drive|Blvd|Boulevard|Pkwy|Parkway|Hwy|Highway|Ave|Avenue|Way|Loop|Ln|Lane|Cir|Circle|Ct|Court|Trl|Trail|Expy|Expressway|Fwy|Freeway|Pass|Run|Pl|Place|Plaza)\b\.?(?:\s+\d{1,4}\b(?:\s+(?:[NSEW]{1,2}|North|South|East|West)\b\.?)?)?/i;

/** The brokers' own office addresses, which sit in every email footer or contact card and are never the listing. */
const OFFICE_ADDRESSES = [/100\s+NE\s+Loop\s+410/i, /153\s+Treeline\s+Park/i, /\bTreeline\s+Park\b/i];

/** What "address", "city" came back from a recovery. */
export interface RecoveredAddress {
  address: string;
  city: string | null;
  zip: string | null;
  /** 'contact-link' (agent's mailto subject) or 'flyer-image' (read off the flyer). */
  via: 'contact-link' | 'flyer-image';
}

function isOffice(s: string): boolean {
  return OFFICE_ADDRESSES.some((re) => re.test(s));
}

/** Tidy a recovered street address ("4520 - 4522  Prologis Macro Drive." -> "4520-4522 Prologis Macro Drive"). */
export function cleanAddress(s: string): string {
  return s
    .replace(/\s+/g, ' ')
    .replace(/\s*[-–]\s*(?=\d)/g, '-')
    .replace(/^[\s,;:]+|[\s,;:.]+$/g, '')
    .trim();
}

/** Subjects of every mailto: link in the email's HTML, decoded. */
export function mailtoSubjects(html: string | undefined): string[] {
  if (!html) return [];
  const out: string[] = [];
  for (const m of html.matchAll(/mailto:[^"'<>\s]*?[?&;]subject=([^"'&<>\s]+)/gi)) {
    try {
      out.push(decodeURIComponent(m[1].replace(/\+/g, ' ').replace(/&amp;/g, '&')));
    } catch {
      /* a malformed escape: skip it */
    }
  }
  return out;
}

/**
 * The listing's address from the agents' contact links, or null. Counts only when the mailto subject IS the address
 * (so a subject like "RE: 29.449 AC near 410 Access Rd" is ignored) and is not a brokerage's own office.
 */
export function addressFromContactLinks(html: string | undefined): string | null {
  const found = new Map<string, number>();
  for (const subj of mailtoSubjects(html)) {
    const s = cleanAddress(subj);
    const m = STREET_RE.exec(s);
    if (!m || isOffice(s)) continue;
    // The whole subject should be (little more than) the address itself.
    if (s.length - m[0].length > 12) continue;
    const a = cleanAddress(m[0]);
    found.set(a, (found.get(a) ?? 0) + 1);
  }
  if (!found.size) return null;
  const ranked = [...found.entries()].sort((a, b) => b[1] - a[1]);
  // The same address spelled two ways ("Macro" / "Marco") is still one address: same street number. A DIFFERENT number
  // with no clear winner (2711 vs 2771) is a typo we cannot settle: say nothing and let the flyer decide.
  const num = (a: string) => a.match(/^\d+/)?.[0] ?? a;
  if (ranked.length > 1 && ranked[0][1] === ranked[1][1] && num(ranked[0][0]) !== num(ranked[1][0])) return null;
  return ranked[0][0];
}

let _client: Anthropic | null = null;
function client(): Anthropic {
  if (!_client) _client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  return _client;
}

const IMAGE_PROMPT =
  'Look ONLY at the images. Is the listed property\'s own STREET ADDRESS (a street number plus a street name) printed in them (flyer headline, body text, map caption)? ' +
  'Never guess or infer it. A cross-street such as "Potranco Rd. & FM 1957", a highway name alone, a neighbouring landmark, or the brokerage\'s own office address is NOT the property\'s address. ' +
  'Reply with JSON only: {"address": string|null, "city": string|null, "zip": string|null}. Use null when no street address for the property is printed.';

/** Ask Claude whether the flyer images print a street address. Returns null when none is found. */
export async function addressFromImages(email: Pick<FetchedEmail, 'subject' | 'body'>, images: GmailImage[]): Promise<RecoveredAddress | null> {
  const imgs = images.slice(0, 5);
  if (!imgs.length) return null;
  const content = [
    ...imgs.map((im) => ({ type: 'image', source: { type: 'base64', media_type: im.mimeType, data: im.data } })),
    { type: 'text', text: `Broker email subject: ${email.subject}\nBody excerpt: ${(email.body || '').slice(0, 1200)}\n\n${IMAGE_PROMPT}` },
  ];
  const msg = await client().messages.create({
    model: MODEL,
    max_tokens: 300,
    messages: [{ role: 'user', content: content as Anthropic.MessageParam['content'] }],
  });
  const text = msg.content.find((b): b is Anthropic.TextBlock => b.type === 'text')?.text ?? '';
  const j = parseJson(text);
  const raw = typeof j?.address === 'string' ? cleanAddress(j.address) : '';
  // Trust the model only if what it returned really reads like a street address and is not an office.
  // The address must START with the street number: "i-10 Frontage Rd" is a road name, not an address.
  if (!raw || STREET_RE.exec(raw)?.index !== 0 || isOffice(raw)) return null;
  const city = typeof j?.city === 'string' && j.city.trim() ? j.city.trim().slice(0, 60) : null;
  const zip = typeof j?.zip === 'string' && /^\d{5}$/.test(j.zip.trim()) ? j.zip.trim() : null;
  return { address: raw, city, zip, via: 'flyer-image' };
}

function parseJson(text: string): Record<string, unknown> | null {
  const t = text.replace(/```json|```/g, '').trim();
  const a = t.indexOf('{');
  const b = t.lastIndexOf('}');
  if (a < 0 || b <= a) return null;
  try {
    return JSON.parse(t.slice(a, b + 1));
  } catch {
    return null;
  }
}

/** Short tag put in a row's notes so an agent knows where a recovered address came from. */
export function recoveryNote(r: RecoveredAddress): string {
  return r.via === 'contact-link'
    ? `[Address taken from the agent's contact link — verify] ${r.address}`
    : `[Address read from the flyer image — verify] ${r.address}`;
}

/**
 * Full recovery for one email: contact links first (free, exact), then the flyer images.
 * `attached` are images already pulled from the message; hosted ones are fetched here.
 */
export async function recoverAddress(email: FetchedEmail, attached: GmailImage[] = []): Promise<RecoveredAddress | null> {
  const viaLink = addressFromContactLinks(email.html);
  if (viaLink) return { address: viaLink, city: null, zip: null, via: 'contact-link' };
  const hosted = await fetchHostedImages(email.html, 4);
  const imgs = [...attached.filter((i) => i.data.length > 20_000), ...hosted];
  return addressFromImages(email, imgs);
}
