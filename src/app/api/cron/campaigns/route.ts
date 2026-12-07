import { withJobLog } from '@/lib/cron-log';
import { safeEqual } from '@/lib/secret-compare';
import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { Resend } from 'resend';
import { unsubscribeUrlFor } from '@/lib/email-tracking';
import { agentTitle } from '@/lib/agent-title';
import { marketingDailyCap, type CapDecision } from '@/lib/email-volume';
import { tagCampaignLinks, campaignSlug } from '@/lib/campaign-utm';
import { campaignHealth, breakerTripped, BREAKER, CANARY } from '@/lib/campaign-health';
import { loadRiskContext, addressRisk, FREE_MAIL } from '@/lib/email-risk';
import { deadDomainsOf, domainOfEmail } from '@/lib/email-domain-check';
import { heldMessage } from '@/lib/campaign-delivery';
import { recordIntegrationFailure } from '@/lib/integration-alert';
import { usesMarketReport, getMarketReportMerge, applyMarketReport, type MarketReportMerge } from '@/lib/market-report-email';

const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY!;

function adminClient() { return createClient(SUPABASE_URL, SERVICE_KEY); }

function applyMergeFields(template: string, ctx: {
  client: { first_name: string; last_name: string; business_name?: string | null; email: string; type: string; unsubscribe_token: string };
  agent: { first_name: string; last_name: string; email: string; phone?: string; title?: string };
  brokerage: string;
  defaultPhone: string;
}, businessUnit?: string, perRecipient?: Record<string, unknown> | null): string {
  const unsubscribeUrl = unsubscribeUrlFor(businessUnit, ctx.client.unsubscribe_token);
  // Per-recipient values stored on the enrollment (crm_campaign_enrollments.merge_fields),
  // e.g. { property: "your lease at 7830 Louis Pasteur" } or a { first_name } override.
  // Applied first, so they win over the contact-record fields below. Values are
  // HTML-escaped; only plain lowercase keys are honoured.
  const escHtml = (v: string) => v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  for (const [key, val] of Object.entries(perRecipient ?? {})) {
    if (/^[a-z_]{1,40}$/.test(key) && typeof val === 'string' && val.trim()) {
      template = template.replaceAll(`{{${key}}}`, escHtml(val.trim()));
    }
  }
  // A {{property}} with no per-recipient value must never reach an inbox raw.
  template = template.replaceAll('{{property}}', 'your recent transaction');
  // A commercial contact is often a company with no person's name on it, and
  // "{{first_name}}" then rendered empty — tenant notices have gone out addressed
  // to "Hi ,". Fall back to the business, then to a plain greeting.
  const person = `${ctx.client.first_name ?? ''} ${ctx.client.last_name ?? ''}`.trim();
  const greeting = (ctx.client.first_name || '').trim() || (ctx.client.business_name || '').trim() || 'there';
  // Names / emails come from the contact record, which lead forms fill with whatever a visitor typed: neutralise tags + quotes
  // so a name can't inject a link or markup into the branded email.
  const esc = (v: string) => v.replace(/[<>"]/g, c => (c === '<' ? '&lt;' : c === '>' ? '&gt;' : '&quot;'));
  return template
    .replaceAll('{{first_name}}', esc(greeting))
    .replaceAll('{{last_name}}', esc(ctx.client.last_name || ''))
    .replaceAll('{{full_name}}', esc(person || (ctx.client.business_name || '').trim() || 'there'))
    .replaceAll('{{email}}', esc(ctx.client.email || ''))
    .replaceAll('{{client_type}}', esc(ctx.client.type || ''))
    .replaceAll('{{agent_name}}', `${ctx.agent.first_name} ${ctx.agent.last_name}`.trim())
    .replaceAll('{{agent_title}}', ctx.agent.title || 'Associate')
    .replaceAll('{{agent_email}}', ctx.agent.email || '')
    .replaceAll('{{agent_phone}}', ctx.agent.phone || ctx.defaultPhone)
    .replaceAll('{{brokerage}}', ctx.brokerage)
    .replaceAll('{{unsubscribe_url}}', unsubscribeUrl);
}

/**
 * The minimum gap between two sends of the same campaign to the same recipient.
 *
 * next_send_at is the primary cadence control and works correctly on its own,
 * but it is a single mutable field: re-enrolling a contact, or editing
 * next_send_at by hand, resets it and would let a recurring campaign go out
 * again inside its own period. This window is the backstop — it is derived from
 * the campaign's own frequency, so it applies to every recurring campaign
 * rather than being special-cased for one of them.
 *
 * Slightly shorter than the nominal period so a send that drifts by a few hours
 * (cron timing, a retry, a month boundary) is never wrongly suppressed.
 */
function cadenceWindowDays(frequency: string): number {
  switch (frequency) {
    case 'monthly':     return 25;
    case 'quarterly':   return 80;
    case 'semi-annual': return 170;
    case 'annual':      return 350;
    default:            return 0; // one-time: the enrollment is deactivated instead
  }
}

function computeNextSend(frequency: string): string | null {
  if (frequency === 'one-time') return null; // one-time campaigns don't recur
  const now = new Date();
  switch (frequency) {
    case 'monthly':     now.setMonth(now.getMonth() + 1); break;
    case 'quarterly':   now.setMonth(now.getMonth() + 3); break;
    case 'semi-annual': now.setMonth(now.getMonth() + 6); break;
    case 'annual':      now.setFullYear(now.getFullYear() + 1); break;
  }
  return now.toISOString();
}

/**
 * Daily email cap, per workspace — see lib/email-volume.ts.
 *
 * Campaigns stop at a daily cap that ramps up with list health (150 → 250 → 400,
 * braking to 75 when bounces or complaints spike); whatever is left over rolls to the
 * next business morning on its own, so "send in batches" needs nobody to remember it.
 * The cap only ever applies here — transactional mail never passes through it.
 */

/**
 * The same time of day on the next business day (Mon–Fri, Central). Keeping the time
 * of day — seconds included — preserves the order recipients were queued in, so a
 * deferred batch goes out in the same priority order the next morning.
 */
function deferToNextSendDay(prev: string | null): string {
  const d = new Date(prev ?? Date.now());
  const weekday = (x: Date) => new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', weekday: 'short' }).format(x);
  do { d.setUTCDate(d.getUTCDate() + 1); } while (d.getTime() <= Date.now() || ['Sat', 'Sun'].includes(weekday(d)));
  return d.toISOString();
}

/** Resend refusing on volume (daily quota or rate limit) rather than on the message itself. */
const isQuotaError = (msg: string | null) => /quota|rate.?limit|too many requests|\b429\b/i.test(msg ?? '');

async function run(req: NextRequest) {
  // Secure the cron endpoint
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret || !safeEqual(req.headers.get('authorization'), `Bearer ${cronSecret}`)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const supabase = adminClient();
  // Resend client is picked per-enrollment based on business unit (see below)

  // Get all due active enrollments (limit 50 per run to stay within Vercel timeout)
  // next_send_at is set to the exact send datetime (CT converted to UTC) at enrollment time,
  // so a simple lte check handles both recurring and one-time campaigns correctly.
  const now = new Date().toISOString();
  const { data: enrollments, error: fetchErr } = await supabase
    .from('crm_campaign_enrollments')
    .select(`
      id, campaign_id, client_id, next_send_at, merge_fields,
      campaign:crm_campaigns!inner(id, name, type, frequency, send_date, send_time, status, email_subject, email_body, sms_body, sender_agent_id, send_as_sender, hold_risky_addresses, business_unit, org_id),
      client:crm_clients!inner(id, first_name, last_name, business_name, email, phone, cell_phone, type, agent_id, unsubscribe_token, unsubscribed_at)
    `)
    .eq('active', true)
    .eq('campaign.status', 'active')
    .is('client.unsubscribed_at', null)
    .not('next_send_at', 'is', null)
    .lte('next_send_at', now)
    // Oldest first, so a queue that spans several runs (or several days, under the
    // daily cap) goes out in the order it was scheduled.
    .order('next_send_at', { ascending: true })
    .limit(50);

  if (fetchErr) {
    console.error('Cron fetch error:', fetchErr);
    return NextResponse.json({ error: fetchErr.message }, { status: 500 });
  }

  // Cadence backstop: load the most recent successful send per
  // (campaign, recipient) for everything due in this run, so a campaign can
  // never go out twice to the same person inside its own period. One query for
  // the whole batch rather than a lookup per enrollment.
  const lastSentAt = new Map<string, string>();
  if (enrollments?.length) {
    const widestWindow = Math.max(
      ...enrollments.map(e => cadenceWindowDays(((e.campaign as any)?.frequency as string) ?? '')),
      0,
    );
    if (widestWindow > 0) {
      const since = new Date(Date.now() - widestWindow * 86400_000).toISOString();
      const { data: recentSends } = await supabase
        .from('crm_campaign_sends')
        .select('campaign_id, client_id, sent_at')
        .eq('status', 'sent')
        .gte('sent_at', since)
        .in('campaign_id', [...new Set(enrollments.map(e => e.campaign_id))])
        .in('client_id', [...new Set(enrollments.map(e => e.client_id))]);
      for (const row of recentSends ?? []) {
        const key = `${row.campaign_id}:${row.client_id}`;
        const prev = lastSentAt.get(key);
        if (!prev || row.sent_at > prev) lastSentAt.set(key, row.sent_at as string);
      }
    }
  }

  if (!enrollments?.length) return NextResponse.json({ processed: 0, sent: 0, failed: 0 });

  // Get agent profiles for all unique agent_ids (client's assigned agent) + sender_agent_ids (campaign override)
  const clientAgentIds = [...new Set((enrollments as any[]).map((e: any) => e.client?.agent_id).filter(Boolean))];
  const senderAgentIds = [...new Set((enrollments as any[]).map((e: any) => e.campaign?.sender_agent_id).filter(Boolean))];
  const allAgentIds = [...new Set([...clientAgentIds, ...senderAgentIds])];
  const { data: agents } = await supabase.from('crm_profiles').select('id, first_name, last_name, email, phone, role').in('id', allAgentIds);
  const agentMap = Object.fromEntries((agents ?? []).map((a: any) => [a.id, a]));

  let sent = 0;
  let failed = 0;
  let deferred = 0;
  let held = 0;

  // A campaign carrying {{market_report}} gets a report built from the live MLS feed,
  // once per run, at send time (lib/market-report-email.ts).
  const needsReport = (c: { type?: string; email_subject?: string | null; email_body?: string | null }) =>
    c.type === 'email' && usesMarketReport(c.email_subject, c.email_body);
  const marketReport: MarketReportMerge | null = (enrollments as any[]).some(e => e.campaign && needsReport(e.campaign))
    ? await getMarketReportMerge()
    : null;

  // How many campaign emails each capped workspace has already sent today. Resend's
  // daily allowance runs on the UTC day, so the count does too.
  const sentToday = new Map<string, number>();
  const capByUnit = new Map<string, CapDecision>();
  const dayStart = new Date(); dayStart.setUTCHours(0, 0, 0, 0);
  for (const unit of new Set((enrollments as any[]).map(e => String(e.campaign?.business_unit ?? '')))) {
    const decision = await marketingDailyCap(supabase, unit);
    capByUnit.set(unit, decision);
    if (decision.cap === null) continue;
    const { count } = await supabase
      .from('crm_campaign_sends')
      .select('id, campaign:crm_campaigns!inner(business_unit)', { count: 'exact', head: true })
      .eq('status', 'sent').eq('type', 'email')
      .gte('sent_at', dayStart.toISOString())
      .eq('campaign.business_unit', unit);
    sentToday.set(unit, count ?? 0);
  }

  // ── Bounce protection (lib/campaign-health.ts, lib/email-risk.ts) ───────────────────────────────────
  // Per campaign in this run: (1) circuit breaker — a campaign bouncing at >= 8% over >= 25 recent sends is PAUSED and the
  // owner alerted; (2) canary — a campaign with < 25 sends so far releases only what's left of its first 25 this run, so a
  // bad list shows itself on a small sample. Bounce events land within minutes, long before the next 15-minute run.
  const trippedCampaigns = new Set<string>();
  const canaryLeft = new Map<string, number>();
  for (const cid of new Set((enrollments as any[]).map(e => String(e.campaign_id)))) {
    const camp = (enrollments as any[]).find(e => String(e.campaign_id) === cid)?.campaign;
    if (!camp || camp.type !== 'email') continue;
    try {
      const h = await campaignHealth(supabase, cid);
      if (breakerTripped(h)) {
        trippedCampaigns.add(cid);
        await supabase.from('crm_campaigns').update({ status: 'paused' }).eq('id', cid).eq('status', 'active');
        await recordIntegrationFailure(`campaign_bounce_${cid}`,
          `Campaign “${camp.name}” was PAUSED automatically: ${h.bounced} of its last ${h.sends} sends bounced (${Math.round(h.rate * 100)}%, limit ${Math.round(BREAKER.maxRate * 100)}%). ` +
          `Bad addresses are already suppressed. Review the list (or verify it) before resuming the campaign.`,
          { subject: `⛔ Campaign paused — ${Math.round(h.rate * 100)}% bounce: ${camp.name}` });
      } else if (h.allTimeSends < CANARY) {
        canaryLeft.set(cid, CANARY - h.allTimeSends);
      } else if (h.sends < BREAKER.minSends) {
        // Cold start after a gap. The breaker only judges the last BREAKER.windowDays of sends and needs
        // BREAKER.minSends of them, so a campaign that has been quiet over a weekend/pause (or was just resumed)
        // has no recent evidence and the old canary — all-time sends < 25 — never applied to it: the whole due
        // batch went out in one run with nothing able to stop it. Release only enough to reach a judgeable
        // sample; the next run's breaker then sees real bounces (they land within minutes) before more goes out.
        canaryLeft.set(cid, Math.max(CANARY - h.sends, 0));
      }
    } catch (e) { console.error('[cron/campaigns] campaign health', cid, e); }
  }
  // Recipients we have never mailed or who never engaged, and domains that have bounced — for the risky-address hold.
  const riskCtx = await loadRiskContext(supabase, [...new Set((enrollments as any[]).map(e => String(e.client_id)))]).catch(() => null);
  // Domains that cannot receive email at all (the domain does not exist, or it has no mail server): a free lookup of the
  // at most 50 recipients of this run, nothing is sent to anyone. These are held back on EVERY campaign, whether or not
  // its risky-address hold is on, because such an address bounces every time. A lookup that is unsure, slow or failing
  // counts as fine (src/lib/email-domain-check.ts).
  const deadDomains = await deadDomainsOf(
    (enrollments as any[]).filter(e => e.campaign?.type === 'email').map(e => e.client?.email as string | null),
    { skip: FREE_MAIL, budgetMs: 8000 },
  ).catch(() => new Set<string>());
  let heldBack = 0;

  for (const enrollment of (enrollments as any[])) {
    const campaign = enrollment.campaign;
    const client = enrollment.client;
    if (!campaign || !client) continue;
    if (trippedCampaigns.has(String(campaign.id))) continue;           // paused by the breaker this run
    if (canaryLeft.has(String(campaign.id))) {                         // first-batch canary
      const left = canaryLeft.get(String(campaign.id))!;
      if (left <= 0) continue;                                         // stays due; next run releases more
      canaryLeft.set(String(campaign.id), left - 1);
    }

    // Use campaign's sender_agent if set, otherwise fall back to client's assigned agent
    const senderAgent = campaign.sender_agent_id
      ? agentMap[campaign.sender_agent_id]
      : agentMap[client.agent_id];
    const isCommercialCampaign = campaign.business_unit === 'commercial';
    const resend = new Resend(((isCommercialCampaign ? process.env.RESEND_API_KEY_COMMERCIAL : process.env.RESEND_API_KEY) ?? '').replace(/[\r\n\s]+$/, ''));
    // Per-workspace sender identity: CRECO campaigns send as zack@crecotx.com,
    // Fair Oaks campaigns as info@fairoaksrealtygroup.com.
    const fallbackAgentEmail = isCommercialCampaign ? 'zack@crecotx.com' : 'info@fairoaksrealtygroup.com';
    const fallbackAgentPhone = isCommercialCampaign ? '210-817-3443' : '210-390-9997';
    const rawAgent = senderAgent ?? { first_name: 'Your', last_name: 'Agent', email: fallbackAgentEmail, phone: fallbackAgentPhone };
    // Never let an agent whose profile email is on the other brand's domain leak across
    // workspaces (e.g. a Fair Oaks address on a CRECO send). Keep it on-domain, else fall back.
    const agentEmailForUnit = (rawAgent.email && rawAgent.email.endsWith(isCommercialCampaign ? '@crecotx.com' : '@fairoaksrealtygroup.com'))
      ? rawAgent.email
      : fallbackAgentEmail;
    const agent = { ...rawAgent, email: agentEmailForUnit };
    const brokerageName = isCommercialCampaign ? 'CRECO' : 'Fair Oaks Realty Group';

    const ctx = {
      client: {
        first_name: client.first_name,
        last_name: client.last_name,
        // applyMergeFields greets a company-only contact by business name. Leaving
        // this out made every such contact render as "Hi there".
        business_name: client.business_name,
        email: client.email,
        type: client.type,
        unsubscribe_token: client.unsubscribe_token ?? '',
      },
      agent: {
        first_name: agent.first_name,
        last_name: agent.last_name,
        email: agent.email,
        phone: agent.phone,
        // Title follows the resolved sender: owner → Broker, others → Associate.
        title: agentTitle((rawAgent as { role?: string | null }).role),
      },
      brokerage: brokerageName,
      defaultPhone: fallbackAgentPhone,
    };

    // Generate a unique tracking ID for this send
    const trackingId = crypto.randomUUID();
    const BASE_URL = 'https://www.fairoaksrealtygroup.com';

    let status: 'sent' | 'failed' | 'skipped' = 'sent';
    let providerId: string | null = null;
    let errorMessage: string | null = null;
    let subjectRendered = '';
    let bodyPreview = '';

    // Backstop: refuse to re-send inside the campaign's own cadence window.
    const windowDays = cadenceWindowDays(campaign.frequency);
    const priorSend = lastSentAt.get(`${campaign.id}:${client.id}`);
    const withinWindow =
      windowDays > 0 &&
      !!priorSend &&
      Date.now() - new Date(priorSend).getTime() < windowDays * 86400_000;

    // Daily cap reached for this workspace: leave the recipient queued for the next
    // business morning instead of sending. Nothing is logged as a send because
    // nothing was attempted.
    const unit = String(campaign.business_unit ?? '');
    const cap = capByUnit.get(unit)?.cap ?? null;
    if (cap !== null && campaign.type === 'email' && client.email && !withinWindow && (sentToday.get(unit) ?? 0) >= cap) {
      await supabase.from('crm_campaign_enrollments')
        .update({ next_send_at: deferToNextSendDay(enrollment.next_send_at) }).eq('id', enrollment.id);
      deferred++;
      continue;
    }

    // The market report couldn't be built (feed unreachable): hold the send — the
    // enrollment stays due and the next run tries again — rather than mailing a report
    // with no figures. Nothing is logged as a send because nothing was attempted.
    if (needsReport(campaign) && !marketReport && !withinWindow && client.email) {
      console.warn(`[cron/campaigns] market report unavailable — holding ${campaign.id} for ${client.id}`);
      held++;
      continue;
    }

    // Atomic claim. Two overlapping cron invocations (a slow run still going when the next 15-minute run
    // starts, or a manual trigger) both read this enrollment as due and both sent it — 12 recipients got the
    // same email 330 ms apart on 2026-09-30. Move next_send_at into the future ONLY IF it still holds the value
    // we read: exactly one run's update matches a row, the other gets 0 rows back and skips. Everything below
    // either advances/deactivates the enrollment or defers it, which replaces this 10-minute lease; if the
    // process dies right here the recipient simply comes due again in 10 minutes.
    {
      const lease = new Date(Date.now() + 10 * 60_000).toISOString();
      const { data: claimed } = await supabase.from('crm_campaign_enrollments')
        .update({ next_send_at: lease })
        .eq('id', enrollment.id).eq('active', true).eq('next_send_at', enrollment.next_send_at)
        .select('id');
      if (!claimed?.length) continue;
    }

    try {
      if (withinWindow) {
        status = 'skipped';
        errorMessage = `Already sent ${campaign.frequency} campaign to this recipient on ${priorSend!.slice(0, 10)} — inside the ${windowDays}-day cadence window`;
      } else if (campaign.type === 'email' && client.email && deadDomains.has(domainOfEmail(client.email))) {
        // The domain cannot receive mail. Held back, never unsubscribed and never added to the dead-email list from here:
        // correcting the address on the contact and releasing it on the campaign sends it.
        status = 'skipped';
        errorMessage = heldMessage('dead-domain', domainOfEmail(client.email));
        heldBack++;
      } else if (campaign.type === 'email' && campaign.hold_risky_addresses && riskCtx && client.email
        && !riskCtx.proven.has(client.id) && addressRisk(client, riskCtx)) {
        // Held, not deleted: a guessed-style address or one at a domain that has already bounced, that we have never
        // delivered to. Mailing it is a ~1-in-3 bounce. "Address is good, send" on the campaign releases it.
        status = 'skipped';
        errorMessage = heldMessage(addressRisk(client, riskCtx)!);
        heldBack++;
      } else if (campaign.type === 'email') {
        if (!client.email) {
          status = 'skipped';
          errorMessage = 'No email address';
        } else {
          const perRecipient = (enrollment as { merge_fields?: Record<string, unknown> | null }).merge_fields ?? null;
          const withReport = (t: string) => (marketReport && needsReport(campaign) ? applyMarketReport(t, marketReport) : t);
          subjectRendered = applyMergeFields(withReport(campaign.email_subject || ''), ctx, campaign.business_unit, perRecipient);
          let renderedBody = applyMergeFields(withReport(campaign.email_body || ''), ctx, campaign.business_unit, perRecipient);
          // Tag on-domain links so GA4 attributes the click to Email + this campaign
          // (not "direct"). Runs after merge, before the open pixel is injected.
          renderedBody = tagCampaignLinks(renderedBody, campaignSlug(campaign.name, campaign.id), client.id);
          bodyPreview = renderedBody.replace(/<[^>]*>/g, '').slice(0, 200);

          // Inject 1×1 tracking pixel just before </body> (or at end if no body tag)
          const pixelUrl = `${BASE_URL}/api/track/open?type=campaign&id=${trackingId}`;
          const pixel = `<img src="${pixelUrl}" width="1" height="1" style="display:none;border:0;" alt="" />`;
          renderedBody = renderedBody.includes('</body>')
            ? renderedBody.replace('</body>', `${pixel}</body>`)
            : renderedBody + pixel;

          // Brand based on business unit
          const isCommercial = campaign.business_unit === 'commercial';
          const brandName = isCommercial ? 'CRECO' : 'Fair Oaks Realty Group';
          const brandDomain = isCommercial ? 'crecotx.com' : 'fairoaksrealtygroup.com';
          // reply_to uses the workspace-correct sender email resolved above (agent.email),
          // so tenant replies land in the right inbox and never bounce from noreply@.
          const replyTo = senderAgent
            ? `${agent.first_name} ${agent.last_name} <${agent.email}>`
            : `${brandName} <${agent.email}>`;

          // Opt-in personal From (crm_campaigns.send_as_sender): the email comes
          // from the sender agent rather than the brand noreply. agent.email is
          // already forced onto this brand's verified domain above.
          const personalFrom = campaign.send_as_sender && senderAgent
            ? `${`${agent.first_name ?? ''} ${agent.last_name ?? ''}`.trim() || brandName} <${agent.email}>`
            : null;
          const emailResult = await resend.emails.send({
            from: personalFrom ?? `${brandName} <noreply@${brandDomain}>`,
            to: client.email,
            subject: subjectRendered,
            html: renderedBody,
            replyTo: replyTo,
            // Mail clients show an "Unsubscribe" control from this header (also a deliverability / compliance signal).
            // The second header is what lets Gmail and Yahoo unsubscribe in one press, without opening a page: they POST to the
            // same link, and both of our unsubscribe addresses act on a POST (a GET only shows the confirm button).
            headers: { 'List-Unsubscribe': `<${unsubscribeUrlFor(campaign.business_unit, client.unsubscribe_token ?? '')}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' },
          });
          if (emailResult.error) {
            throw new Error(`Resend: ${emailResult.error.message ?? JSON.stringify(emailResult.error)}`);
          }
          providerId = emailResult.data?.id ?? null;
        }
      } else if (campaign.type === 'sms') {
        const toPhone = client.cell_phone || client.phone;
        if (!toPhone) {
          status = 'skipped';
          errorMessage = 'No mobile number';
        } else if (!process.env.TWILIO_ACCOUNT_SID || !process.env.TWILIO_AUTH_TOKEN) {
          status = 'skipped';
          errorMessage = 'Twilio not configured';
        } else {
          // SMS via Twilio — skipped until Twilio is configured
          status = 'skipped';
          errorMessage = 'SMS not yet configured — add Twilio credentials to enable';
        }
      }
    } catch (err: any) {
      status = 'failed';
      errorMessage = err?.message ?? String(err);
    }

    // Log the send (include tracking_id so the pixel can match back to this record)
    await supabase.from('crm_campaign_sends').insert([{
      campaign_id: campaign.id,
      client_id: client.id,
      enrollment_id: enrollment.id,
      type: campaign.type,
      status,
      provider_id: providerId,
      error_message: errorMessage,
      subject: subjectRendered || null,
      body_preview: bodyPreview || null,
      tracking_id: trackingId,
      org_id: campaign.org_id,
    }]);

    // Stamp last_touched_at on the client so the contact shows as recently touched
    if (status === 'sent') {
      await supabase.from('crm_clients').update({ last_touched_at: now }).eq('id', client.id);
      if (campaign.type === 'email') sentToday.set(unit, (sentToday.get(unit) ?? 0) + 1);
    }

    // Resend refused on volume. The message was fine, so the recipient must not be
    // dropped: keep them enrolled for the next business morning, and stop sending for
    // this workspace today — every further attempt would fail the same way.
    if (status === 'failed' && campaign.type === 'email' && isQuotaError(errorMessage)) {
      await supabase.from('crm_campaign_enrollments')
        .update({ next_send_at: deferToNextSendDay(enrollment.next_send_at) }).eq('id', enrollment.id);
      sentToday.set(unit, Math.max(sentToday.get(unit) ?? 0, cap ?? Number.MAX_SAFE_INTEGER));
      failed++; deferred++;
      continue;
    }

    // Advance next_send_at — for one-time campaigns, deactivate the enrollment
    const nextSend = computeNextSend(campaign.frequency);
    if (campaign.frequency === 'one-time') {
      await supabase.from('crm_campaign_enrollments').update({ active: false, next_send_at: null }).eq('id', enrollment.id);
      // Mark the campaign completed only once it has no active enrollments left. Each run
      // handles at most 50 enrollments, so a one-time campaign with more recipients spans
      // several runs; completing it after the first enrollment dropped it out of the
      // `status = 'active'` query and silently stranded everyone after the first batch
      // (the Elkhorn send stopped at 50 of 157 until the status was reset by hand).
      const { count: remaining } = await supabase
        .from('crm_campaign_enrollments')
        .select('*', { count: 'exact', head: true })
        .eq('campaign_id', campaign.id)
        .eq('active', true);
      if (!remaining) {
        await supabase.from('crm_campaigns').update({ status: 'completed' }).eq('id', campaign.id);
      }
    } else {
      await supabase.from('crm_campaign_enrollments').update({ next_send_at: nextSend }).eq('id', enrollment.id);
    }

    if (status === 'sent') sent++;
    else if (status === 'failed') failed++;
  }

  return NextResponse.json({
    processed: enrollments.length, sent, failed, deferred, held, held_back: heldBack,
    caps: Object.fromEntries([...capByUnit].map(([u, d]) => [u, { cap: d.cap, reason: d.reason, sentToday: sentToday.get(u) ?? 0 }])),
  });
}

export const GET = withJobLog('campaigns', run);
