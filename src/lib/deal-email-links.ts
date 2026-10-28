// Click tracking for email sent from the CRM (deal card, contact card, Compose, doc emails — all go through
// /api/gmail/send). Opens are mostly mail scanners, so a click on a listing or flyer link is the signal worth a
// call. Links to our own sites are rewritten to /api/track/click, which logs the click on the crm_deal_emails
// row and redirects. Links to anywhere else are left alone, so the redirect can never be used to bounce
// someone to a third-party site. Ported from the High Ground CRM (2026-10-28).

/** Where the tracker lives: the CRM's own origin, same host as the open pixel. */
export const TRACK_BASE = 'https://www.fairoaksrealtygroup.com';

export const TRACKED_HOSTS = new Set([
  'fairoaksrealtygroup.com', 'www.fairoaksrealtygroup.com', // the CRM + the Fair Oaks site
  'crecotx.com', 'www.crecotx.com',
  'elkhornpoint.com', 'www.elkhornpoint.com',
  'fairoaksranchplaza.com', 'www.fairoaksranchplaza.com',
]);

export function isTrackableUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' && TRACKED_HOSTS.has(u.hostname.toLowerCase()) && !u.pathname.startsWith('/api/track/');
  } catch { return false; }
}

/** Short name for a link, shown on the card ("crecotx.com", "crecotx.com/listings/5402-rigsby"). */
export function linkLabel(raw: string): string {
  try {
    const u = new URL(raw);
    const host = u.hostname.replace(/^www\./i, '');
    const path = u.pathname.replace(/^\/+|\/+$/g, '');
    return (path ? `${host}/${path}` : host).slice(0, 60);
  } catch { return 'link'; }
}

/** Rewrite every href to one of our sites so it goes through the click tracker for this email. */
export function trackLinks(html: string, trackingId: string, base = TRACK_BASE): string {
  return html.replace(/href="([^"]+)"/gi, (whole, href: string) => {
    const url = href.replace(/&amp;/g, '&');
    if (!isTrackableUrl(url)) return whole;
    return `href="${base}/api/track/click?id=${trackingId}&amp;to=${encodeURIComponent(url)}"`;
  });
}
