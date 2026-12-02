/**
 * Universal Lead Webhook
 * POST /api/webhook/lead
 * Authorization: Bearer <WEBHOOK_SECRET>
 *
 * Use this endpoint with Zapier, Make, or any platform that can send a webhook.
 * Supports leads from Crexi, LoopNet, CoStar, or any other source.
 *
 * Body (all fields optional except first_name/last_name OR name, and email):
 * {
 *   "first_name": "John",
 *   "last_name": "Doe",
 *   "name": "John Doe",          // alternative to first/last
 *   "email": "john@example.com",
 *   "phone": "210-555-1234",
 *   "source": "Crexi",           // e.g. Crexi, LoopNet, CoStar, Referral, etc.
 *   "type": "Tenant",            // Buyer | Seller | Tenant | Landlord/Investor | Agent | Broker
 *   "message": "Interested in...",
 *   "tags": ["Hot Lead"],        // extra tags to add (New Lead always added)
 *   "asset_types": ["Industrial"],
 *   "budget": "$5,000/mo",
 *   "size_range": "5,000-10,000 SF",
 *   "city": "San Antonio",
 *   "state": "TX",
 * }
 */

import { tagLeadNotes } from '@/lib/lead-listing-tag';
import { NextRequest, NextResponse } from 'next/server';
import { newLeadHold } from '@/lib/lead-hold';
import { createLeadFollowUpTask, isSameSubmission, isSubscriptionLead } from '@/lib/lead-followup';
import { maybeAutoEnrollLead } from '@/lib/lead-autoenroll';
import { createClient } from '@supabase/supabase-js';
import { Resend } from 'resend';
import { sendMonitored, LEAD_NOTIFY_KEY } from '@/lib/integration-alert';
import { rateLimit } from '@/lib/ratelimit';
import { WEB_SYNC_TYPES, findByPhone, syncProspectExtras } from '@/lib/web-lead-sync';
import { screenSubmission } from '@/lib/bot-guard';
import { channelFor, parseJourney, intOrNull, visitorFields } from '@/lib/lead-context';
import { stripClickTracking } from '@/lib/strip-click-tracking';

const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY!;
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET;
// Dedicated secret for the crecotx.com → CRM lead hand-off, so that integration
// can be rotated without touching the shared secret the older feeds use.
const CRM_LEAD_WEBHOOK_SECRET = process.env.CRM_LEAD_WEBHOOK_SECRET;
const NOTIFICATION_EMAIL = process.env.LEAD_NOTIFICATION_EMAIL ?? 'info@crecotx.com';

function adminClient() { return createClient(SUPABASE_URL, SERVICE_KEY); }

function esc(s: string | null | undefined): string {
  return (s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export async function POST(req: NextRequest) {
  // ── Rate limit ────────────────────────────────────────────────────────────
  const rl = await rateLimit(req, 'webhook');
  if (!rl.success) return NextResponse.json({ error: 'Too many requests' }, { status: 429 });

  // ── Auth: require Bearer token in Authorization header ─────────────────────
  // Use: Authorization: Bearer <WEBHOOK_SECRET>
  // Do NOT pass secrets as URL query params — they appear in server logs.
  const authHeader = req.headers.get('authorization');
  const apiKey = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : null;
  // Timing-safe comparison to prevent secret enumeration via timing attacks
  const matches = (expected: string | undefined) =>
    !!expected && !!apiKey && apiKey.length === expected.length &&
    require('crypto').timingSafeEqual(Buffer.from(apiKey), Buffer.from(expected));
  const secretValid = matches(WEBHOOK_SECRET) || matches(CRM_LEAD_WEBHOOK_SECRET);
  if (!secretValid) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  let body: Record<string, unknown>;
  try { body = await req.json(); } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const rawFirst = body.first_name as string | undefined;
  const rawLast = body.last_name as string | undefined;
  const rawName = body.name as string | undefined;
  const email = body.email as string | undefined;
  const phone = body.phone as string | undefined;
  // crecotx.com sets web_lead_sync (it no longer holds a CRM database key): also match a returning contact by phone,
  // log the lead on email_lead_imports and open a Prospect deal. Off for every other sender. See lib/web-lead-sync.ts.
  const webSync = body.web_lead_sync === true;
  const labelOverride = webSync && typeof body.lead_source_label === 'string' && body.lead_source_label.trim() ? body.lead_source_label.trim().slice(0, 120) : null;
  const source = (body.source as string | undefined) ?? 'Unknown';
  const leadSourceLabel = labelOverride ?? source;   // display label only; subscription / AI-agent checks keep using `source`
  const rawType = body.type as string | undefined;
  const message = body.message as string | undefined;

  // ── Attribution passthrough ───────────────────────────────────────────────
  // crecotx.com forwards the visitor's utm/referrer/landing page with the lead.
  // Only non-empty strings are carried through, so a sender that omits them
  // leaves the columns null rather than writing empty strings the dashboard
  // would then have to treat as "recorded".
  const attrStr = (v: unknown, max = 200): string | null => {
    if (typeof v !== 'string') return null;
    const t = stripClickTracking(v).trim();
    return t ? t.slice(0, max) : null;
  };
  // v2 tracker fields forwarded by the sending site (visitor id, visit count, first touch, click ids, env).
  const visitor = visitorFields(body as Record<string, unknown>);
  const attrFields: Record<string, string> = {};
  for (const k of ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content',
                   'referrer', 'landing_page', 'page_path', 'page_title', 'surface',
                   'geo', 'device', 'channel', 'lead_site'] as const) {
    const v = attrStr(body[k], k === 'referrer' || k === 'landing_page' || k === 'page_path' ? 300 : 200);
    if (v) attrFields[k] = v;
  }
  // Derive the channel when the sender gave us signals but no bucket, so
  // first-party numbers stay comparable across both sites.
  if (!attrFields.channel && (attrFields.referrer || attrFields.utm_medium || attrFields.utm_source)) {
    attrFields.channel = channelFor(attrFields.referrer ?? null, attrFields.utm_medium ?? null, attrFields.utm_source ?? null, visitor.click_ids);
  }
  // Visit journey + dwell — jsonb/int, so they can't ride the string loop above.
  // A sender that forwards none (Crexi/LoopNet/Zapier) simply leaves them null.
  const journeySteps = parseJourney(body.journey);
  const journeyFields: Record<string, unknown> = {};
  if (journeySteps) journeyFields.journey = journeySteps;
  const tos = intOrNull(body.time_on_site_sec);
  if (tos != null) journeyFields.time_on_site_sec = tos;
  const pv = intOrNull(body.page_views, 1000) ?? (journeySteps ? journeySteps.length : null);
  if (pv != null) journeyFields.page_views = pv;
  if (visitor.visitor_id) journeyFields.visitor_id = visitor.visitor_id;
  if (visitor.visit_count != null) journeyFields.visit_count = visitor.visit_count;
  if (visitor.first_touch) journeyFields.first_touch = visitor.first_touch;
  if (visitor.click_ids) journeyFields.click_ids = visitor.click_ids;
  if (visitor.env) journeyFields.env = visitor.env;

  const extraTags = (body.tags as string[] | undefined) ?? [];
  // Webhook leads are commercial by default (Crexi, LoopNet, CoStar); override with business_unit param
  const unit: 'residential' | 'commercial' = (body.business_unit as string | undefined) === 'residential' ? 'residential' : 'commercial';
  const asset_types = body.asset_types as string[] | undefined;
  const budget = body.budget as string | undefined;
  const size_range = body.size_range as string | undefined;
  const city = body.city as string | undefined;
  const state = body.state as string | undefined;

  // Parse name
  let first_name = rawFirst ?? '';
  let last_name = rawLast ?? '';
  if (!first_name && rawName) {
    const parts = rawName.trim().split(/\s+/);
    first_name = parts[0] ?? rawName;
    last_name = parts.slice(1).join(' ');
  }

  // Gibberish-name screen only (lib/bot-guard.ts). This endpoint is
  // secret-authenticated server-to-server, so there is no browser to time and no
  // honeypot to read — the sending site runs those on its own form. A 200 keeps
  // the sender from raising a delivery-failure alert over a filtered bot.
  if (screenSubmission(body, { route: 'webhook/lead', browserForm: false, names: [`${first_name} ${last_name}`, rawName], email })) {
    return NextResponse.json({ success: true, clientId: null, isNew: false, filtered: true });
  }

  // A lead needs a NAME and at least one way to reach them. Requiring an email
  // specifically used to drop every phone-only capture on the floor — the site's
  // one-field CTA invites "email or phone", so both must be accepted here.
  if (!first_name || (!email && !phone)) {
    return NextResponse.json({ error: 'first_name (or name) and an email or phone are required' }, { status: 400 });
  }

  // Validate type
  const VALID_TYPES = ['Buyer', 'Seller', 'Tenant', 'Landlord/Investor', 'Agent', 'Broker'];
  const clientType = (webSync ? WEB_SYNC_TYPES : VALID_TYPES).includes(rawType ?? '') ? rawType! : 'Buyer';
  const company = webSync && typeof body.company === 'string' ? body.company.trim().slice(0, 200) : '';

  const supabase = adminClient();

  // ── Owner ────────────────────────────────────────────────────────────────
  // The broker (super_admin) owns web leads unless the caller names someone:
  // .in(['admin','super_admin']).limit(1) returned whichever row came first,
  // so a lead could land on another admin.
  const requestedAgentId = typeof body.agent_id === 'string' ? body.agent_id : null;
  let adminId: string | undefined;
  if (requestedAgentId) {
    const { data: named } = await supabase.from('crm_profiles').select('id').eq('id', requestedAgentId).maybeSingle();
    adminId = named?.id;
  }
  // crecotx.com names the lead's owner and backup by CRM login (Zack owns his
  // own listings, Brian the rest, each backing up the other).
  const profileIdByEmail = async (v: unknown): Promise<string | undefined> => {
    if (typeof v !== 'string' || !/^[^@\s]+@[^@\s]+$/.test(v)) return undefined;
    const { data } = await supabase.from('crm_profiles').select('id').ilike('email', v.trim()).limit(1).maybeSingle();
    return data?.id;
  };
  if (!adminId) adminId = await profileIdByEmail(body.owner_email);
  const backupId = await profileIdByEmail(body.backup_email);
  if (!adminId) {
    const { data: superAdmin } = await supabase.from('crm_profiles').select('id').eq('role', 'super_admin').limit(1).maybeSingle();
    adminId = superAdmin?.id;
  }
  if (!adminId) {
    const { data: anyAdmin } = await supabase.from('crm_profiles').select('id').in('role', ['admin', 'super_admin']).limit(1).maybeSingle();
    adminId = anyAdmin?.id;
  }
  if (!adminId) return NextResponse.json({ error: 'No admin found to assign lead to' }, { status: 500 });

  // ── Deduplicate by email, or by phone when that is all we have ────────────
  // Matching on an undefined email would either error or collide with every
  // other email-less row, so the key has to follow whichever field we got.
  const dedupeCol = email ? 'email' : 'phone';
  const dedupeVal = email ?? phone!;
  const { data: existingByKey } = await supabase.from('crm_clients')
    .select('id, tags, lead_source, channel, visitor_id, created_at, agent_id').eq(dedupeCol, dedupeVal).maybeSingle();
  const existing = existingByKey ?? (webSync && email ? await findByPhone(supabase, phone) : null);

  let clientId: string;
  let isNew = false;

  if (existing) {
    // Update tags on existing client (add New Lead + extra tags if not already there)
    const mergedTags = [...new Set([...(existing.tags ?? []), 'New Lead', ...extraTags])];
    await supabase.from('crm_clients').update({
      tags: mergedTags,
      lead_source: existing.lead_source || leadSourceLabel,
      // Backfill attribution only when the contact has none. A returning lead
      // that arrives with a campaign shouldn't lose it just because we already
      // knew the person — but a later direct visit must not overwrite the
      // original acquisition source either.
      ...(existing.channel ? {} : { ...attrFields, ...journeyFields }),
      // A returning contact keeps their original acquisition source, but we still learn this browser's identity.
      ...(existing.visitor_id ? {} : { ...(visitor.visitor_id ? { visitor_id: visitor.visitor_id } : {}), ...(visitor.env ? { env: visitor.env } : {}) }),
    }).eq('id', existing.id);
    clientId = existing.id;
    if (visitor.visitor_id) await supabase.from('site_visitor_links').upsert({ visitor_id: visitor.visitor_id, client_id: clientId, source: 'lead_form' }, { onConflict: 'visitor_id' });

    // The website's own writer (pushToCrm) usually creates the contact a moment before this
    // webhook runs, so "existing" here often means "created by this same submission". Give it
    // its call-back task now rather than waiting for the SLA cron to backstop it. Not for
    // subscriptions, and createLeadFollowUpTask won't add a second task to anyone who has one.
    if (isSameSubmission(existing.created_at) && !isSubscriptionLead({ source, event: body.event, subscriptionType: body.subscription_type })) {
      await createLeadFollowUpTask(supabase, {
        clientId,
        name: `${first_name} ${last_name}`.trim(),
        email, phone,
        channel: (attrFields as Record<string, unknown>)?.channel as string | null ?? existing.channel ?? null,
        leadSite: (attrFields as Record<string, unknown>)?.lead_site as string | null ?? null,
        campaign: (attrFields as Record<string, unknown>)?.utm_campaign as string | null ?? null,
        source,
        businessUnit: unit,
        detail: typeof message === 'string' && message ? `Message: ${message}` : null,
        ownerId: (existing.agent_id as string | null) ?? adminId,
      });
    }
  } else {
    isNew = true;
    const unsubscribe_token = crypto.randomUUID();
    const noteLines = [
      `📩 Lead from ${source}`,
      message ? `Message: ${message}` : '',
    ].filter(Boolean).join('\n');

    const leadTag = await tagLeadNotes(supabase, unit, noteLines);
    const { data: newClient, error: insertErr } = await supabase.from('crm_clients').insert([{
      first_name,
      last_name,
      email: email ?? '',
      phone: phone ?? '',
      business_name: company,
      type: clientType,
      notes: leadTag.notes,
      tagged_listing_ids: leadTag.tagged_listing_ids,
      agent_id: adminId,
      assigned_agent_ids: backupId && backupId !== adminId ? [backupId] : [],
      lead_source: leadSourceLabel,
      business_unit: unit,
      tags: unit === 'commercial'
        ? ['New Lead', 'CRECO', ...extraTags]
        : ['New Lead', ...extraTags],
      unsubscribe_token,
      // Attribution forwarded by the sending site (crecotx.com) or by
      // Zapier/Make. Every field is optional: a webhook that sends none still
      // creates the client exactly as before, just without a channel.
      ...attrFields,
      ...journeyFields,
      ...(asset_types ? { asset_types } : {}),
      ...(budget ? { budget } : {}),
      ...(size_range ? { size_range } : {}),
      ...(city ? { city } : {}),
      ...(state ? { state } : {}),
      ...(await newLeadHold(supabase)),   // every new lead stops with the broker first, whatever its source (lib/lead-hold.ts)
    }]).select('id').single();
    if (insertErr || !newClient) {
      // Fail loud so the web form / Zapier retries instead of dropping the lead
      // (and so we don't send the "added new contact" email for a lead we lost).
      console.error('[webhook] lead insert failed:', insertErr?.message ?? insertErr);
      return NextResponse.json({ error: 'Could not save lead' }, { status: 500 });
    }
    clientId = newClient.id;
    if (visitor.visitor_id) await supabase.from('site_visitor_links').upsert({ visitor_id: visitor.visitor_id, client_id: clientId, source: 'lead_form' }, { onConflict: 'visitor_id' });

    // Speed-to-lead. Only for a NEWLY created contact — a repeat enquiry
    // from someone already in the book should not spawn a second chore.
    await createLeadFollowUpTask(supabase, {
      clientId,
      name: `${first_name} ${last_name}`.trim(),
      email, phone,
      channel: (attrFields as Record<string, unknown>)?.channel as string | null ?? null,
      leadSite: (attrFields as Record<string, unknown>)?.lead_site as string | null ?? null,
      campaign: (attrFields as Record<string, unknown>)?.utm_campaign as string | null ?? null,
      source,
      businessUnit: unit,
      detail: typeof message === 'string' && message ? `Message: ${message}` : null,
      ownerId: adminId,
    });
  }

  if (webSync) {
    await syncProspectExtras(supabase, { body, clientId, agentId: (existing?.agent_id as string | null) ?? adminId ?? null,
      firstName: first_name, lastName: last_name, email, phone, message: typeof message === 'string' ? message : '', sourceLabel: leadSourceLabel });
  }

  // ── Notify team via email ─────────────────────────────────────────────────
  // A caller that already emailed its own team (the crecotx.com forms do) passes
  // notify:false, so one web lead doesn't produce two internal alerts.
  const notifyInternally = body.notify !== false;
  if (process.env.RESEND_API_KEY && notifyInternally) {
    const resend = new Resend(process.env.RESEND_API_KEY);
    await sendMonitored(resend, {
      from: 'Fair Oaks Realty Group <noreply@fairoaksrealtygroup.com>',
      to: NOTIFICATION_EMAIL,
      subject: `📬 New Lead from ${esc(source)}: ${esc(first_name)} ${esc(last_name)}`,
      html: `
        <div style="font-family:sans-serif;max-width:600px">
          <h2 style="color:#1a1a2e">New Lead — ${esc(source)}</h2>
          <p style="color:#666">${isNew ? '✅ Added as new CRM contact' : '⚠️ Contact already existed — tags updated'}</p>
          <table style="border-collapse:collapse;width:100%">
            <tr><td style="padding:8px 12px;font-weight:bold;background:#f9f9f9;border:1px solid #eee">Name</td><td style="padding:8px 12px;border:1px solid #eee">${esc(first_name)} ${esc(last_name)}</td></tr>
            <tr><td style="padding:8px 12px;font-weight:bold;background:#f9f9f9;border:1px solid #eee">Email</td><td style="padding:8px 12px;border:1px solid #eee">${email ? `<a href="mailto:${esc(email)}">${esc(email)}</a>` : '—'}</td></tr>
            <tr><td style="padding:8px 12px;font-weight:bold;background:#f9f9f9;border:1px solid #eee">Phone</td><td style="padding:8px 12px;border:1px solid #eee">${esc(phone) || '—'}</td></tr>
            <tr><td style="padding:8px 12px;font-weight:bold;background:#f9f9f9;border:1px solid #eee">Source</td><td style="padding:8px 12px;border:1px solid #eee">${esc(source)}</td></tr>
            <tr><td style="padding:8px 12px;font-weight:bold;background:#f9f9f9;border:1px solid #eee">Type</td><td style="padding:8px 12px;border:1px solid #eee">${esc(clientType)}</td></tr>
            ${message ? `<tr><td style="padding:8px 12px;font-weight:bold;background:#f9f9f9;border:1px solid #eee">Message</td><td style="padding:8px 12px;border:1px solid #eee">${esc(message)}</td></tr>` : ''}
          </table>
          <p style="margin-top:16px"><a href="https://www.fairoaksrealtygroup.com/crm" style="background:#c9922c;color:#fff;padding:10px 20px;border-radius:6px;text-decoration:none;font-weight:bold">View in CRM →</a></p>
        </div>
      `,
    }, LEAD_NOTIFY_KEY, { failSubject: '⚠️ A lead alert did not send', label: 'Website lead notification (webhook/lead)' });  // failure recorded to integration-health; the lead itself was saved
  }

  // New website leads can be enrolled in the brand's welcome sequence. Off
  // unless LEAD_AUTOENROLL_UNITS names this unit; see lib/lead-autoenroll.ts.
  // Not for subscribers: someone who only asked for a community newsletter (e.g. fairoaksranchplaza.com) is not a sales lead
  // and must not receive the brand's lead-nurture sequence.
  // Not for leads an outside AI agent passed on (crecotx.com /api/v1/inquiries, source "AI agent: ..."): the person has
  // not written to us themselves, so a human follows up first and no automated series goes to them.
  const fromAiAgent = /(^|[^a-z])ai[- ]agent/i.test(source);
  if (isNew && !fromAiAgent && !isSubscriptionLead({ source, event: body.event, subscriptionType: body.subscription_type })) {
    await maybeAutoEnrollLead(supabase, { clientId, agentId: adminId ?? null, businessUnit: unit });
  }

  return NextResponse.json({ success: true, clientId, isNew });
}
