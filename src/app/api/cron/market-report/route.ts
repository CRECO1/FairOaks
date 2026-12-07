/**
 * GET /api/cron/market-report — daily. Moved here from crecotx.com (2026-11-18) so the public site holds no CRM database key.
 *
 * Fully-automated quarterly market-report send. Does nothing unless the commercial CRM campaign named "Quarterly Market Report"
 * is armed. Content + schedule live on that ONE campaign: edit its subject/body in the campaign editor, then set its Send Date.
 * On/after that date this emails the CURRENT "Market Report"-tagged commercial contacts (new signups are included automatically),
 * then CLEARS the send date so it never repeats. Idempotent: the date is cleared with a conditional update BEFORE sending.
 * `?dry=1` reports the recipient count without claiming or sending. Auth: CRON_SECRET.
 *
 * Same send hygiene as the campaign sender where it applies (2026-12): each email carries a List-Unsubscribe header, and
 * an address whose domain cannot receive email is held back and logged as such. The "looks guessed" hold is deliberately
 * NOT applied here: these people asked for the report, so their address was given, not guessed.
 */
import { withJobLog } from '@/lib/cron-log';
import { NextRequest, NextResponse } from 'next/server';
import { Resend } from 'resend';
import { safeEqual } from '@/lib/secret-compare';
import { adminClient } from '@/lib/supabase-admin';
import { unsubscribeUrlFor } from '@/lib/email-tracking';
import { deadDomainsOf, domainOfEmail } from '@/lib/email-domain-check';
import { FREE_MAIL } from '@/lib/email-risk';
import { heldMessage } from '@/lib/campaign-delivery';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 300;

const CAMPAIGN_NAME = 'Quarterly Market Report';

interface Recipient { id: string; first_name: string | null; last_name: string | null; business_name: string | null; email: string; unsubscribe_token: string | null }

function applyMerge(template: string, c: Recipient): string {
  // Commercial contacts are often companies with no person name — fall back to the business, then a plain greeting.
  const greeting = (c.first_name || '').trim() || (c.business_name || '').trim() || 'there';
  return template
    .replaceAll('{{first_name}}', greeting)
    .replaceAll('{{last_name}}', c.last_name || '')
    .replaceAll('{{full_name}}', `${c.first_name ?? ''} ${c.last_name ?? ''}`.trim() || (c.business_name || 'there'))
    .replaceAll('{{email}}', c.email || '')
    .replaceAll('{{client_type}}', 'Broker')
    .replaceAll('{{brokerage}}', 'CRECO')
    .replaceAll('{{agent_name}}', 'Zachary Stovall')
    .replaceAll('{{agent_email}}', 'info@crecotx.com')
    .replaceAll('{{agent_phone}}', '210-817-3443')
    .replaceAll('{{unsubscribe_url}}', unsubscribeUrlFor('commercial', c.unsubscribe_token ?? ''));
}

async function run(req: NextRequest) {
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret || !safeEqual(req.headers.get('authorization'), `Bearer ${cronSecret}`)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const dry = req.nextUrl.searchParams.get('dry') === '1';
  const supabase = adminClient();
  const today = new Date().toISOString().slice(0, 10);

  const { data: camps, error: campErr } = await supabase.from('crm_campaigns')
    .select('id, email_subject, email_body, send_date').eq('business_unit', 'commercial').eq('name', CAMPAIGN_NAME).limit(1);
  if (campErr) return NextResponse.json({ ok: false, error: 'campaign lookup failed' }, { status: 500 });
  const campaign = camps?.[0];
  if (!campaign) return NextResponse.json({ ok: true, armed: false, reason: 'no "Quarterly Market Report" campaign found' });
  if (!campaign.send_date || campaign.send_date > today) return NextResponse.json({ ok: true, armed: false, send_date: campaign.send_date, today });

  const { data: recips } = await supabase.from('crm_clients')
    .select('id, first_name, last_name, business_name, email, unsubscribe_token')
    .eq('business_unit', 'commercial').contains('tags', ['Market Report']).is('unsubscribed_at', null).not('email', 'is', null);
  const list = (recips ?? []).filter((c): c is Recipient => !!c.email && c.email.includes('@'));
  // Free lookup, nothing is sent; an unsure or failed lookup holds nobody back (src/lib/email-domain-check.ts).
  const deadDomains = await deadDomainsOf(list.map(c => c.email), { skip: FREE_MAIL, budgetMs: 15_000 }).catch(() => new Set<string>());
  const heldList = list.filter(c => deadDomains.has(domainOfEmail(c.email)));
  const sendList = list.filter(c => !deadDomains.has(domainOfEmail(c.email)));
  if (dry) return NextResponse.json({ ok: true, dry: true, armed: true, would_send: sendList.length, would_hold_back: heldList.length, send_date: campaign.send_date, subject: campaign.email_subject });

  // Build the mail client BEFORE claiming: a missing key used to throw after the date was cleared, which used up the send with nothing sent.
  const resend = new Resend((process.env.RESEND_API_KEY_COMMERCIAL ?? '').replace(/[\r\n\s]+$/, ''));

  // Claim the send by clearing the date — only if still armed for THIS date, so a concurrent/re-run no-ops.
  const { data: claimed } = await supabase.from('crm_campaigns').update({ send_date: null }).eq('id', campaign.id).eq('send_date', campaign.send_date).select('id');
  if (!claimed?.length) return NextResponse.json({ ok: true, armed: false, reason: 'already sent / claimed by a concurrent run' });

  // Best-effort send log. crm_campaign_sends.enrollment_id is NOT NULL, so a passive enrollment is created per recipient.
  const logSend = async (c: Recipient, row: Record<string, unknown>) => {
    try {
      const { data: ex } = await supabase.from('crm_campaign_enrollments').select('id').eq('campaign_id', campaign.id).eq('client_id', c.id).limit(1);
      const enrollmentId = ex?.[0]?.id ?? (await supabase.from('crm_campaign_enrollments').insert([{ campaign_id: campaign.id, client_id: c.id, active: false }]).select('id')).data?.[0]?.id;
      if (enrollmentId) await supabase.from('crm_campaign_sends').insert([{ campaign_id: campaign.id, client_id: c.id, enrollment_id: enrollmentId, type: 'email', ...row }]);
    } catch { /* logging never blocks the send */ }
  };

  let sent = 0;
  const errors: { email: string; error: string }[] = [];
  for (const c of sendList) {
    try {
      const html = applyMerge(campaign.email_body || '', c);
      const subject = applyMerge(campaign.email_subject || 'CRECO — Texas Commercial Market Report', c);
      const result = await resend.emails.send({
        from: 'CRECO <noreply@crecotx.com>', to: c.email, subject, html, replyTo: 'zack@crecotx.com',
        headers: { 'List-Unsubscribe': `<${unsubscribeUrlFor('commercial', c.unsubscribe_token ?? '')}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' },
      });
      // Resend reports a rejected send in `error` instead of throwing; without this check a rejected email was counted as sent.
      if (result.error) throw new Error(result.error.message || 'send rejected');
      sent++;
      await logSend(c, { status: 'sent', subject, provider_id: result.data?.id ?? null });
    } catch (e) {
      errors.push({ email: c.email, error: (e as Error).message?.slice(0, 140) ?? 'send failed' });
    }
  }
  // Held back, shown as such on the campaign: the domain cannot receive email.
  for (const c of heldList) await logSend(c, { status: 'skipped', error_message: heldMessage('dead-domain', domainOfEmail(c.email)) });
  // Nobody received anything (every send was rejected): put the date back so the report is not silently used up, and say so.
  if (sent === 0 && sendList.length > 0) {
    await supabase.from('crm_campaigns').update({ send_date: campaign.send_date }).eq('id', campaign.id).is('send_date', null);
    return NextResponse.json({ ok: false, error: `none of the ${sendList.length} market report emails could be sent; the send date was put back`, sent: 0, total: list.length, errors: errors.length, sent_for_date: campaign.send_date });
  }
  return NextResponse.json({ ok: true, sent, held_back: heldList.length, total: list.length, errors, sent_for_date: campaign.send_date });
}

export const GET = withJobLog('market-report', run);
