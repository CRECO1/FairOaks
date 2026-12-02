import { NextRequest, NextResponse } from 'next/server';
import { newLeadHold } from '@/lib/lead-hold';
import { resolveClientIp } from '@/lib/client-ip';
import { maybeAutoEnrollLead } from '@/lib/lead-autoenroll';
import { createClient } from '@supabase/supabase-js';
import { Resend } from 'resend';
import { sendMonitored, LEAD_NOTIFY_KEY } from '@/lib/integration-alert';
import { rateLimit } from '@/lib/ratelimit';
import { verifyRecaptcha, RECAPTCHA_REJECTED } from '@/lib/recaptcha';
import { screenSubmission } from '@/lib/bot-guard';
import { contactAllowed } from '@/lib/public-form-guard';
import { buildLeadContext } from '@/lib/lead-context';

const NOTIFICATION_EMAIL = process.env.LEAD_NOTIFICATION_EMAIL ?? 'info@crecotx.com';
const FROM_EMAIL = process.env.FROM_EMAIL ?? 'noreply@fairoaksrealtygroup.com';

function esc(s: string | null | undefined): string {
  return (s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export async function POST(req: NextRequest) {
  try {
    const rl = await rateLimit(req, 'quiz');
    if (!rl.success) {
      return NextResponse.json({ error: 'Too many requests — please wait a few minutes.' }, { status: 429 });
    }

    const body = await req.json().catch(() => null);
    if (body === null) return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });

    // Honeypot, mandatory fill time, gibberish name (lib/bot-guard.ts). Looks
    // successful to the bot; nothing is stored.
    if (screenSubmission(body, { route: 'quiz', browserForm: true, names: [body.name], email: body.email })) {
      return NextResponse.json({ success: true });
    }

    // Per-contact budget across all public forms (a botnet rotating IPs, or someone submitting a victim's address).
    if (!(await contactAllowed(body.email, body.phone))) {
      return NextResponse.json({ error: 'Too many requests — please wait a while and try again.' }, { status: 429 });
    }

    // reCAPTCHA v3 — a no-op until RECAPTCHA_SECRET_KEY is set (see lib/recaptcha.ts).
    const captcha = await verifyRecaptcha(
      body.recaptchaToken,
      'quiz_lead',
      resolveClientIp(req.headers).replace(/^unknown$/, '') || undefined,
    );
    if (!captcha.ok) {
      console.warn('[quiz_lead] reCAPTCHA rejected', captcha.reason, captcha.score);
      return NextResponse.json(RECAPTCHA_REJECTED, { status: 403 });
    }
    const { name, email, phone, answers, business_unit } = body;
    const unit: 'residential' | 'commercial' = business_unit === 'commercial' ? 'commercial' : 'residential';

    if (!name || !email) {
      return NextResponse.json({ error: 'Name and email are required' }, { status: 400 });
    }

    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(email)) {
      return NextResponse.json({ error: 'Invalid email address' }, { status: 400 });
    }

    if (typeof name !== 'string' || name.length > 200 || email.length > 254
      || (phone != null && (typeof phone !== 'string' || phone.length > 40))
      || (answers != null && (typeof answers !== 'object' || JSON.stringify(answers).length > 5000))) {
      return NextResponse.json({ error: 'One of the fields is too long or invalid.' }, { status: 400 });
    }

    const answerSummary = Object.entries(answers ?? {})
      .map(([k, v]) => `${k}: ${Array.isArray(v) ? (v as string[]).join(', ') : v}`)
      .join('\n');

    // Attribution: the quiz client now sends utm/referrer/page in the body;
    // buildLeadContext merges those with request-derived geo/device/channel.
    // Previously the quiz persisted nothing here, so every quiz buyer landed
    // in the CRM with a blank source.
    const attr = buildLeadContext(req, body as Record<string, unknown>);

    // ── Save lead to Supabase ───────────────────────────────────────────────────
    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    // Server-side writes must use the SERVICE ROLE key — the publishable key would
    // fail silently under RLS. Require it and log loudly if it's missing, so a
    // config gap never looks like a quietly-dropped lead.
    const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

    if (!supabaseUrl || !supabaseKey) {
      console.error('[quiz/lead] Missing NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY — quiz lead NOT saved');
    } else {
      const supabase = createClient(supabaseUrl, supabaseKey, { auth: { autoRefreshToken: false, persistSession: false } });
      const { error: leadErr } = await supabase.from('leads').insert([{
        name,
        email,
        phone: phone ?? null,
        source: 'quiz',
        status: 'new',
        quiz_data: answers ?? {},
        message: `Quiz Answers:\n${answerSummary}`,
        utm_source: attr.utm_source, utm_medium: attr.utm_medium, utm_campaign: attr.utm_campaign,
        utm_term: attr.utm_term, utm_content: attr.utm_content,
        referrer: attr.referrer, landing_page: attr.landing_page,
        page_path: attr.page_path, page_url: attr.page_url, page_title: attr.page_title,
        surface: attr.surface, geo: attr.geo, device: attr.device, channel: attr.channel,
      }]);
      if (leadErr) console.error('[quiz/lead] leads insert failed:', leadErr.message);
    }

    // ── Auto-create CRM client from quiz lead ──────────────────────────────────
    const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (supabaseUrl && serviceKey) {
      try {
        const supabaseAdmin = createClient(supabaseUrl, serviceKey);
        const { data: adminProfile } = await supabaseAdmin.from('crm_profiles').select('id').in('role', ['admin', 'super_admin']).limit(1).maybeSingle();
        const adminId = adminProfile?.id;
        if (adminId) {
          const { data: existing } = await supabaseAdmin.from('crm_clients').select('id').eq('email', email).maybeSingle();
          if (!existing) {
            const nameParts = name.trim().split(/\s+/);
            const unsubscribe_token = crypto.randomUUID();
            await supabaseAdmin.from('crm_clients').insert([{
              first_name: nameParts[0] ?? name,
              last_name: nameParts.slice(1).join(' ') ?? '',
              email,
              phone: phone ?? '',
              type: 'Buyer',
              notes: `📩 Website Quiz lead\nQuiz Answers:\n${answerSummary}`,
              agent_id: adminId,
              assigned_agent_ids: [],
              lead_source: 'Website Quiz',
              business_unit: unit,
              tags: unit === 'commercial' ? ['New Lead', 'Website Lead', 'CRECO'] : ['New Lead', 'Website Lead'],
              unsubscribe_token,
              utm_source: attr.utm_source, utm_medium: attr.utm_medium, utm_campaign: attr.utm_campaign,
              utm_term: attr.utm_term, utm_content: attr.utm_content,
              referrer: attr.referrer, landing_page: attr.landing_page,
              page_path: attr.page_path, page_title: attr.page_title,
              surface: attr.surface, geo: attr.geo, device: attr.device, channel: attr.channel,
              ...(await newLeadHold(supabaseAdmin)),   // every new lead stops with the broker first (lib/lead-hold.ts)
            }]).select('id').single().then(async ({ data: created }) => {
              // Welcome sequence: off unless LEAD_AUTOENROLL_UNITS names this unit.
              if (created?.id) await maybeAutoEnrollLead(supabaseAdmin, { clientId: created.id, agentId: adminId ?? null, businessUnit: unit as 'commercial' | 'residential' });
            });
          }
        }
      } catch (crmErr) {
        console.error('Quiz CRM sync error:', crmErr);
      }
    }

    // ── Send email notifications via Resend ────────────────────────────────────
    if (process.env.RESEND_API_KEY) {
      const resend = new Resend(process.env.RESEND_API_KEY);

      // Notify the team
      await sendMonitored(resend, {
        from: FROM_EMAIL,
        to: NOTIFICATION_EMAIL,
        subject: `🏠 New Quiz Lead: ${name}`,
        html: `
          <div style="font-family:sans-serif;max-width:600px">
            <h2 style="color:#1a1a2e">New Quiz Lead — Fair Oaks Realty Group</h2>
            <table style="border-collapse:collapse;width:100%">
              <tr><td style="padding:8px 12px;font-weight:bold;background:#f9f9f9;border:1px solid #eee">Name</td><td style="padding:8px 12px;border:1px solid #eee">${esc(name)}</td></tr>
              <tr><td style="padding:8px 12px;font-weight:bold;background:#f9f9f9;border:1px solid #eee">Email</td><td style="padding:8px 12px;border:1px solid #eee"><a href="mailto:${esc(email)}">${esc(email)}</a></td></tr>
              <tr><td style="padding:8px 12px;font-weight:bold;background:#f9f9f9;border:1px solid #eee">Phone</td><td style="padding:8px 12px;border:1px solid #eee">${esc(phone) || '—'}</td></tr>
              <tr><td style="padding:8px 12px;font-weight:bold;background:#f9f9f9;border:1px solid #eee">Source</td><td style="padding:8px 12px;border:1px solid #eee">Home Finder Quiz</td></tr>
            </table>
            <h3 style="color:#1a1a2e;margin-top:20px">Quiz Answers:</h3>
            <pre style="background:#f5f5f5;padding:12px;border-radius:4px;white-space:pre-wrap">${esc(answerSummary)}</pre>
          </div>
        `,
      }, LEAD_NOTIFY_KEY, { failSubject: '⚠️ A lead alert did not send', label: 'Quiz lead notification' });  // failure recorded to integration-health; the lead is already saved

      // Auto-reply to the lead
      await resend.emails.send({
        from: FROM_EMAIL,
        to: email,
        subject: 'Your personalized home recommendations — Fair Oaks Realty Group',
        html: `
          <div style="font-family:sans-serif;max-width:600px">
            <h2 style="color:#1a1a2e">Hi ${esc(name)},</h2>
            <p>Thanks for completing our Home Finder Quiz! Based on your answers, one of our local experts will reach out personally with home recommendations matched to your criteria.</p>
            <p>Want to connect sooner? Call us at <a href="tel:+12103909997">210-390-9997</a>.</p>
            <br/>
            <p>— The Fair Oaks Realty Group Team</p>
          </div>
        `,
      }).catch(err => console.error('Quiz auto-reply email failed (non-fatal):', err));
    }

    return NextResponse.json({ success: true });
  } catch (err) {
    console.error('Quiz lead error:', err);
    return NextResponse.json({ error: 'Failed to submit quiz lead' }, { status: 500 });
  }
}
