import { NextRequest } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { rateLimit } from '@/lib/ratelimit';

const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY!;

// GET only shows a confirm button; POST (the button, or an RFC 8058 one-click) unsubscribes. Mail scanners and link previewers
// fetch every URL in an email, so a GET that changed state unsubscribed people who never clicked (Nov 2026 audit).
export async function GET(req: NextRequest) { return handle(req, false); }
export async function POST(req: NextRequest) { return handle(req, true); }

async function handle(req: NextRequest, act: boolean) {
  const rl = await rateLimit(req, 'unsubscribe');
  if (!rl.success) {
    return new Response('<h2>Too many requests</h2><p>Please wait a moment and try again.</p>', { headers: { 'Content-Type': 'text/html' }, status: 429 });
  }

  const token = req.nextUrl.searchParams.get('token');
  if (!token) return new Response('<h2>Invalid link</h2>', { headers: { 'Content-Type': 'text/html' }, status: 400 });

  const supabase = createClient(SUPABASE_URL, SERVICE_KEY);
  let { data: client } = await supabase
    .from('crm_clients')
    .select('id, business_unit')
    .eq('unsubscribe_token', token)
    .maybeSingle();
  // The card this link was sent to may have been merged into another one since (supabase/contact-merge-2026-12.sql keeps
  // the merged-away card's code). The link must still work: it unsubscribes the card that person now is.
  if (!client) {
    const { data: merged } = await supabase.from('crm_contact_merges').select('keeper').eq('dup_unsubscribe_token', token).order('merged_at', { ascending: false }).limit(1).maybeSingle();
    if (merged?.keeper) {
      const kept = await supabase.from('crm_clients').select('id, business_unit').eq('id', merged.keeper).maybeSingle();
      client = kept.data;
    }
  }

  if (!client) {
    return new Response(`<!DOCTYPE html><html><body style="font-family:sans-serif;text-align:center;padding:60px"><h2>Link not found</h2><p>This unsubscribe link is invalid or has already been used.</p></body></html>`, { headers: { 'Content-Type': 'text/html' }, status: 404 });
  }

  if (!act) {
    const b = client.business_unit === 'commercial' ? 'CRECO' : 'Fair Oaks Realty Group';
    return new Response(`<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"></head><body style="font-family:sans-serif;text-align:center;padding:60px;color:#333"><h2 style="color:#1a1a2e">Unsubscribe from ${b}?</h2><p>Press the button to stop receiving campaign messages.</p><form method="POST" action="?token=${encodeURIComponent(token)}"><button type="submit" style="padding:12px 28px;font-size:16px;border:0;border-radius:8px;background:#1a1a2e;color:#fff;cursor:pointer">Yes, unsubscribe me</button></form></body></html>`, { headers: { 'Content-Type': 'text/html', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' } });
  }

  await supabase.from('crm_clients').update({ unsubscribed_at: new Date().toISOString() }).eq('id', client.id);
  await supabase.from('crm_campaign_enrollments').update({ active: false }).eq('client_id', client.id);
  // Action plans are marketing email too. The sender already skips an unsubscribed contact; this also takes them off the plans,
  // the same as the commercial unsubscribe does (api/webhook/site).
  await supabase.from('crm_action_plan_enrollments').update({ active: false }).eq('client_id', client.id);

  // Brand the page per business unit so a commercial contact never sees "Fair Oaks".
  const brand = client.business_unit === 'commercial' ? 'CRECO' : 'Fair Oaks Realty Group';
  return new Response(`<!DOCTYPE html><html><body style="font-family:sans-serif;text-align:center;padding:60px;color:#333"><h2 style="color:#1a1a2e">You've been unsubscribed</h2><p>You will no longer receive campaign messages from <strong>${brand}</strong>.</p><p style="color:#999;font-size:13px;margin-top:24px">To re-subscribe, contact your agent directly.</p></body></html>`, { headers: { 'Content-Type': 'text/html' } });
}
