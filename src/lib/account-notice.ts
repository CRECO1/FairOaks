import 'server-only';
import { Resend } from 'resend';
import { ALERT_INBOX } from '@/lib/call-sla';
import { sendMonitored } from '@/lib/integration-alert';

// A short plain email to someone about their OWN CRM login (password changed, and later: signed in on a new device).
// Same mail key and From choice as the scheduled-job alert (lib/job-watch.ts), and the same inbox map, so a notice about the owner's
// login lands in the inbox he reads. Recorded under the 'account_notices' monitor so a failing send shows on System health.

const esc = (s: string) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));

/** "Mon, Dec 7, 3:12 PM Central": every time a person reads in these notices is Central. */
export function centralStamp(d: Date = new Date()): string {
  return `${d.toLocaleString('en-US', { timeZone: 'America/Chicago', weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })} Central`;
}

/** Never throws; false when nothing was sent (no mail key, no address, or the mail service refused). */
export async function sendAccountNotice(toEmail: string, subject: string, paragraphs: string[]): Promise<boolean> {
  const commercialKey = process.env.RESEND_API_KEY_COMMERCIAL;
  const key = (commercialKey || process.env.RESEND_API_KEY || '').replace(/[\r\n\s]+$/, '');
  const asked = toEmail.trim().toLowerCase();
  const to = ALERT_INBOX[asked] ?? asked;
  if (!key || !to) { console.error('[account-notice] no mail key or no address; the notice was not sent'); return false; }
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;max-width:560px;margin:0 auto;padding:24px;color:#374151;font-size:15px;line-height:1.55">`
    + paragraphs.map(p => `<p style="margin:0 0 14px">${esc(p)}</p>`).join('')
    + `<p style="margin:20px 0 0;color:#9ca3af;font-size:12px">CRECO CRM &middot; (210) 817-3443</p></div>`;
  const r = await sendMonitored(new Resend(key), {
    from: commercialKey ? 'CRECO CRM <noreply@crecotx.com>' : 'Fair Oaks Realty Group <noreply@fairoaksrealtygroup.com>',
    to: [to], subject: subject.slice(0, 180), html,
  }, 'account_notices', { label: 'Account notice' });
  return r.ok;
}
