import { NextRequest, NextResponse } from 'next/server';
import { adminClient } from '@/lib/supabase-admin';
import { rateLimit } from '@/lib/ratelimit';
import { SCANNER_UA } from '@/lib/campaign-engagement';
import { isTrackableUrl, linkLabel } from '@/lib/deal-email-links';
import { taskTarget, urgentTask } from '@/lib/email-reply-task';

/**
 * Click on a link in an email sent from the CRM (/api/gmail/send rewrites links to our sites, see
 * lib/deal-email-links.ts). Ported from the High Ground CRM (2026-10-28).
 *
 * Logs the click on the crm_deal_emails row, then redirects to the link. Mail filters (Defender Safe Links,
 * Mimecast, Proofpoint…) fetch every link within seconds of delivery, so a click only counts as a person
 * when it isn't a scanner by the same rules the campaign engagement report uses: a scanner user agent,
 * a click within 30 seconds of the send, or a different link in the same email within 10 seconds.
 * Scanner clicks are still kept in `clicks` (human: false) so the card can be checked against them.
 *
 * A person's first click creates an urgent "call them" task for whoever sent the email.
 * Needs supabase/deal-email-clicks.sql; until it is applied the row lookup fails and the redirect still works.
 */
const HOME = 'https://www.crecotx.com';
const TOO_SOON_MS = 30_000;
const QUICK_MS = 10_000;

type Click = { at: string; link: string; human: boolean };

export async function GET(req: NextRequest) {
  const to = req.nextUrl.searchParams.get('to') ?? '';
  const dest = isTrackableUrl(to) ? to : HOME;
  const redirect = NextResponse.redirect(dest, { status: 302 });
  redirect.headers.set('Cache-Control', 'no-store');

  const id = req.nextUrl.searchParams.get('id') ?? '';
  if (!/^[0-9a-f-]{36}$/i.test(id) || !(await rateLimit(req, 'track')).success) return redirect;

  try {
    const db = adminClient();
    const { data: row, error } = await db.from('crm_deal_emails')
      .select('id, deal_id, client_id, from_email, to_email, created_at, clicks, click_count, first_clicked_at')
      .eq('tracking_id', id).eq('direction', 'sent').limit(1).maybeSingle();
    if (error || !row) return redirect;

    const now = new Date();
    const link = linkLabel(dest);
    const prior: Click[] = Array.isArray(row.clicks) ? row.clicks : [];
    const ua = req.headers.get('user-agent') ?? '';
    const tooSoon = now.getTime() - Date.parse(row.created_at) < TOO_SOON_MS;
    const burst = prior.some(c => c.link !== link && now.getTime() - Date.parse(c.at) < QUICK_MS);
    const human = !!ua && !SCANNER_UA.test(ua) && !tooSoon && !burst;

    const clicks = [...prior, { at: now.toISOString(), link, human }].slice(-50);
    await db.from('crm_deal_emails').update({
      clicks,
      ...(human ? {
        click_count: (row.click_count ?? 0) + 1,
        last_clicked_at: now.toISOString(),
        ...(row.first_clicked_at ? {} : { first_clicked_at: now.toISOString() }),
      } : {}),
    }).eq('id', row.id);

    // First time a person clicks this email: put a call at the top of the sender's list.
    if (human && !row.first_clicked_at) {
      const who = await taskTarget(db, { deal_id: row.deal_id, client_id: row.client_id, from_email: row.from_email });
      if (who) {
        const time = now.toLocaleTimeString('en-US', { timeZone: 'America/Chicago', hour: 'numeric', minute: '2-digit' });
        const made = await urgentTask(db, who, {
          title: `Call ${who.name} — clicked your email`, type: 'call',
          notes: `🖱 CLICKED ${time}: opened ${link} in the email you sent to ${row.to_email}. They're looking at it now.`,
        });
        if (made) {
          await db.from('crm_notifications').insert({
            recipient_id: who.ownerId, sender_id: null, type: 'email_click',
            message: `🖱 ${who.name} clicked ${link} in your email — call them`.slice(0, 280),
            entity_type: who.dealId ? 'deal' : 'contact', entity_id: who.dealId ?? who.clientId,
          });
        }
      }
    }
  } catch (e) {
    console.error('[track/click]', e); // never block the redirect
  }
  return redirect;
}
