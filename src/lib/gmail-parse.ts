// Reading a Gmail API message (format=full) into the plain text the CRM keeps for received email.
// Same rules as /api/cron/gmail-replies and the manual Sync: prefer the text/plain part, drop quoted history,
// "On … wrote:" tails and disclaimers.

/* eslint-disable @typescript-eslint/no-explicit-any */
export const decodeBase64 = (s: string) => Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf-8');

export function extractBody(payload: any): string {
  if (!payload) return '';
  const walk = (p: any, mime: string): string => {
    if (p.mimeType === mime && p.body?.data) return decodeBase64(p.body.data);
    for (const part of p.parts ?? []) { const got = walk(part, mime); if (got) return got; }
    return '';
  };
  const plain = walk(payload, 'text/plain');
  if (plain) return plain;
  const html = walk(payload, 'text/html');
  if (html) return html.replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|li|tr)>/gi, '\n').replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n\n').trim();
  if (payload.body?.data) return decodeBase64(payload.body.data);
  return '';
}

export function cleanBody(raw: string): string {
  const out: string[] = [];
  for (const line of raw.split('\n')) {
    const t = line.trim();
    if (t.startsWith('>')) continue;
    if (/^On .{5,160} wrote:$/.test(t)) break;
    if (/^-{2,}\s*Original Message\s*-{2,}/i.test(t)) break;   // Outlook quote header
    if (/^From: .+/.test(t) && out.length > 0) break;          // Outlook inline header
    if (/^[-_]{3,}/.test(t)) break;
    if (/^CONFIDENTIALITY NOTICE/i.test(t)) break;
    if (/^This (e-?mail|message) (message |communication )?(is intended|may contain)/i.test(t)) break;
    if (/^(Thanks,?|Thank you,?|Best,?|Regards,?|Sincerely,?|Cheers,?)$/i.test(t)) { out.push(line); break; }
    out.push(line);
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** Out-of-office and other auto-responders, so they don't look like a client answering. */
export function isAutoReply(headers: { name: string; value: string }[], subject: string): boolean {
  const h = (n: string) => headers.find(x => x.name.toLowerCase() === n)?.value ?? '';
  const auto = h('auto-submitted').toLowerCase();
  return (!!auto && auto !== 'no') || !!h('x-autoreply') || !!h('x-autorespond')
    || /auto(matic)? ?reply|out of (the )?office|autoreply|away from (the )?office/i.test(subject);
}
