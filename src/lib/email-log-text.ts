// What the CRM keeps of an email it sends (crm_deal_emails.body), and the plain-text twin that goes out
// next to the HTML. Ported from the High Ground CRM (2026-10-28).

/** Plain text of an HTML email that keeps paragraphs, list items and line breaks; no signature, no images. */
export function emailLogText(html: string, max = 4000): string {
  const sigAt = html.search(/<div[^>]*class="gmail_signature"/i);
  return (sigAt >= 0 ? html.slice(0, sigAt) : html)
    .replace(/<img[^>]*>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6]|blockquote)>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/gi, ' ').replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&amp;/gi, '&')
    .split('\n').map(l => l.replace(/[ \t]+/g, ' ').trim()).join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, max);
}

// "I want to see everything that was emailed to the clients." For email the CRM sends, keep the email itself
// (formatting, images, links, signature) so the deal / contact card can show it exactly as it went out. Only
// the open-tracking pixel is dropped. Links keep their original addresses (this is the body from before click
// tracking rewrote them).
export function emailRecordHtml(html: string, max = 200_000): string {
  return html
    .replace(/<img[^>]*\/api\/track\/open[^>]*>/gi, '')
    .slice(0, max);
}

/** Is this stored body the full HTML email (CRM-sent since 2026-10-28) rather than a plain-text copy? */
export const isHtmlBody = (body: string | null | undefined) => !!body && /<(p|div|br|img|table|strong)\b/i.test(body);

/**
 * Plain-text twin of an outgoing HTML email (the text/plain part next to the HTML). Unlike the log copy it
 * keeps the signature, and links keep their address: "schedule a tour (https://…)".
 */
export function emailPlainText(html: string, max = 100_000): string {
  const withLinks = html.replace(/<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, (_m, href: string, inner: string) => {
    const label = inner.replace(/<[^>]*>/g, '').trim();
    const url = href.replace(/&amp;/g, '&');
    if (!label) return '';
    return label === url || /^(mailto|tel):/i.test(url) ? label : `${label} (${url})`;
  });
  return emailLogText(withLinks.replace(/<div[^>]*class="gmail_signature"[^>]*>/gi, '<div>\n-- \n'), max);
}
