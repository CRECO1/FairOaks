import { withJobLog } from '@/lib/cron-log';
import { safeEqual } from '@/lib/secret-compare';
import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { Resend } from 'resend';
import { sendMonitored } from '@/lib/integration-alert';
import { FEEDS } from '@/lib/drive-sheet-feeds';
import type { DriveContext } from '@/lib/drive-server';

/**
 * GET /api/cron/campaign-call-digest — weekday mornings.
 * Emails Brian the people newly marked "Call" (or who replied) on the Camp Bullis + 8026 Vantage call sheet.
 * Each person is listed once; what was already sent is kept in audit_logs. Nothing new, no email.
 * ?dry=1 reports the counts without sending or recording. Secured by CRON_SECRET.
 */
export const maxDuration = 60;

const TO = 'brian@crecotx.com';
const ACTION = 'campaign_call_digest';
const SHEET = 'https://www.fairoaksrealtygroup.com/crm/commercial?doc=7650a5e5-23ff-4c26-b062-a3f19bcbfebb';
const esc = (s: string) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));

async function run(req: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (!secret || !safeEqual(req.headers.get('authorization'), `Bearer ${secret}`)) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const dry = req.nextUrl.searchParams.get('dry') === '1';
  const admin = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false } });
  // The feed itself drops held leads and private-deal contacts, which Brian must not see.
  const dc = { admin, userDb: admin } as unknown as DriveContext;

  // The record of what was sent is filed under Brian's profile (audit_logs needs an actor). Without it, send nothing.
  const { data: brian } = await admin.from('crm_profiles').select('id').ilike('email', TO).maybeSingle();
  if (!brian?.id) return NextResponse.json({ error: 'Recipient profile not found' }, { status: 500 });
  const { data: done, error } = await admin.from('audit_logs').select('metadata').eq('action', ACTION).order('created_at', { ascending: false }).limit(1000);
  if (error) return NextResponse.json({ error: 'Could not read what was already sent' }, { status: 500 });
  const sent = new Set((done ?? []).flatMap(r => ((r.metadata as { keys?: string[] })?.keys ?? [])));

  const sections: Array<{ title: string; keys: string[]; rows: string[][] }> = [];
  for (const key of ['camp_bullis_calls', 'vantage_calls'] as const) {
    const feed = await FEEDS[key].build(dc);
    // Row cells: What to do, Contact, Company, Phone, Opens, Email, Last call
    const fresh = feed.rows.map(r => ({ k: `${key}:${r.key}:${r.cells[0]}`, cells: r.cells }))
      .filter(r => (r.cells[0] === 'Call' || r.cells[0] === 'Replied') && !sent.has(r.k));
    if (fresh.length) sections.push({ title: feed.title, keys: fresh.map(r => r.k), rows: fresh.map(r => r.cells) });
  }
  const keys = sections.flatMap(s => s.keys);
  if (dry || !keys.length) return NextResponse.json({ ok: true, dry, new: keys.length, byList: sections.map(s => ({ list: s.title, new: s.keys.length })) });

  const apiKey = process.env.RESEND_API_KEY_COMMERCIAL;
  if (!apiKey) return NextResponse.json({ error: 'No email key' }, { status: 500 });
  const td = 'padding:6px 10px;border-bottom:1px solid #e5e7eb;';
  const html = `<div style="font:14px Arial,sans-serif;color:#111827;">
<p>New to call since the last email:</p>
${sections.map(s => `<h3 style="margin:18px 0 6px;">${esc(s.title)} (${s.rows.length})</h3><table style="border-collapse:collapse;">${s.rows.map(c => `<tr><td style="${td}">${c[0] === 'Replied' ? '<b>Replied</b> · ' : ''}${esc(c[1] || '')}</td><td style="${td}">${esc(c[2])}</td><td style="${td}white-space:nowrap;">${esc(c[3] || 'no number')}</td></tr>`).join('')}</table>`).join('')}
<p style="margin-top:18px;"><a href="${SHEET}">Open the call sheet</a></p></div>`;
  const res = await sendMonitored(new Resend(apiKey), { from: 'CRECO CRM <noreply@crecotx.com>', to: TO, subject: `${keys.length} to call: Camp Bullis + Vantage`, html }, ACTION, { label: 'Campaign call list' });
  if (!res.ok) return NextResponse.json({ error: res.error }, { status: 502 });
  const { error: logError } = await admin.from('audit_logs').insert({ actor_id: brian.id, action: ACTION, target_type: 'drive_doc', target_id: null, metadata: { keys } });
  if (logError) console.error('[campaign-call-digest] sent but not recorded', logError.message);
  return NextResponse.json({ ok: true, new: keys.length });
}

export const GET = withJobLog('campaign-call-digest', run);
