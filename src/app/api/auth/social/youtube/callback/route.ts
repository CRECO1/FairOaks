import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { cookies } from 'next/headers';
import { getCrmProfileUser } from '@/lib/crm-auth';
import { nonceMatches, verifyOAuthState } from '@/lib/oauth-state';
import { encryptToken } from '@/lib/token-crypto';
import { safeJson } from '@/lib/safe-json';

const CRM_BASE = 'https://www.fairoaksrealtygroup.com/crm/residential';
const BASE_URL = process.env.NEXT_PUBLIC_BASE_URL!;

export async function GET(req: NextRequest) {
  const code = req.nextUrl.searchParams.get('code');
  const stateParam = req.nextUrl.searchParams.get('state');
  const error = req.nextUrl.searchParams.get('error');

  // Signed, expiring state minted by the init route for the logged-in user (lib/oauth-state). The session user at THIS
  // callback must be that same user, so a forged callback can't bind someone else's account to a CRM user.
  const st = verifyOAuthState(stateParam);
  const userId = st?.uid ?? '';
  const isPopup = st?.popup === true;

  const done = (qs: string) =>
    isPopup
      ? NextResponse.redirect(`${BASE_URL}/api/auth/social/done?${qs}`)
      : NextResponse.redirect(`${CRM_BASE}?${qs}`);

  if (error || !code || !stateParam) {
    console.error('[youtube/callback] OAuth error:', { error, code: !!code, hasState: !!stateParam });
    return done('social=error&platform=youtube&reason=oauth_denied');
  }

  const cookieStore = await cookies();
  if (!st || !nonceMatches(st.nonce, cookieStore.get('yt_oauth_nonce')?.value)) {
    console.error('[youtube/callback] Invalid or expired state');
    return done('social=error&platform=youtube&reason=invalid_state');
  }
  cookieStore.delete('yt_oauth_nonce');
  const sessionUser = await getCrmProfileUser(req);
  if (!sessionUser || sessionUser.id !== userId) {
    console.error('[youtube/callback] Session user does not match the user this flow was started for');
    return done('social=error&platform=youtube&reason=invalid_state');
  }

  const supabase = createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
    { auth: { autoRefreshToken: false, persistSession: false } }
  );

  // Verify user exists and get org_id for social_connections
  const { data: profile } = await supabase
    .from('crm_profiles')
    .select('id, org_id')
    .eq('id', userId)
    .maybeSingle();

  if (!profile) {
    return done('social=error&platform=youtube&reason=invalid_user');
  }

  // Exchange code for tokens
  const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: process.env.GOOGLE_CLIENT_ID!,
      client_secret: process.env.GOOGLE_CLIENT_SECRET!,
      redirect_uri: `${BASE_URL}/api/auth/social/youtube/callback`,
      grant_type: 'authorization_code',
    }),
  });

  const tokenData = await safeJson<{ access_token?: string; refresh_token?: string; expires_in?: number }>(tokenRes, 'youtube/callback token');
  if (!tokenData?.access_token) {
    console.error('[youtube/callback] Token exchange failed:', tokenData);
    return done('social=error&platform=youtube&reason=token_exchange');
  }

  // Get YouTube channel info
  const channelRes = await fetch(
    'https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true',
    { headers: { Authorization: `Bearer ${tokenData.access_token}` } }
  );
  const channelData = await safeJson<{ items?: Array<{ id?: string; snippet?: { title?: string; thumbnails?: Record<string, { url?: string }> } }> }>(channelRes, 'youtube/callback channel');
  const channel = channelData?.items?.[0];

  if (!channel) {
    console.error('[youtube/callback] No YouTube channel found:', channelData);
    return done('social=error&platform=youtube&reason=no_channel');
  }

  const now = new Date().toISOString();

  await supabase
    .from('social_connections')
    .upsert(
      {
        agent_id: userId,
        org_id: profile.org_id,
        platform: 'youtube',
        platform_account_id: channel.id,
        account_name: channel.snippet?.title || channel.id,
        access_token: encryptToken(tokenData.access_token),
        refresh_token: tokenData.refresh_token ? encryptToken(tokenData.refresh_token) : null,
        // Refresh token is permanent — store null so UI never shows as "expired"
        // The publish function auto-refreshes the access token before every post
        expires_at: null,
        is_active: true,
        updated_at: now,
      },
      { onConflict: 'agent_id,platform,platform_account_id' }
    );

  return done('social=connected&platform=youtube');
}
