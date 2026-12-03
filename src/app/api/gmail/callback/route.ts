import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { encryptToken } from '@/lib/token-crypto';
import { getCrmProfileUser } from '@/lib/crm-auth';
import { nonceMatches, signOAuthState, verifyOAuthState } from '@/lib/oauth-state';

const BASE_URL     = (process.env.NEXT_PUBLIC_BASE_URL ?? 'https://www.fairoaksrealtygroup.com').replace(/[\r\n\s]+$/, '');
const REDIRECT_URI = `${BASE_URL}/api/gmail/callback`;
const CRM_URL      = `${BASE_URL}/crm`;

const SCOPES = [
  'https://www.googleapis.com/auth/gmail.modify', // read + mark read/unread, archive, star, trash (supersedes gmail.readonly; cannot permanently delete)
  'https://www.googleapis.com/auth/gmail.send',
  'https://www.googleapis.com/auth/gmail.settings.basic',
  'https://www.googleapis.com/auth/calendar.events',
  'https://www.googleapis.com/auth/userinfo.email',
].join(' ');

export async function GET(req: NextRequest) {
  const code     = req.nextUrl.searchParams.get('code');
  const stateRaw = req.nextUrl.searchParams.get('state');
  const error    = req.nextUrl.searchParams.get('error');

  // ── Google Analytics connection borrows this callback ────────────────────
  // A Google OAuth client only accepts redirect URIs registered against it in
  // the Cloud console, and this one is already registered and working.
  // Registering a second URI would mean desktop console access, which is the
  // whole thing the GA connection is designed to avoid. The `ga4:` state prefix
  // cannot collide with the Gmail flow's "userId|bu|retry|nonce" format, and
  // returning here early leaves the Gmail path untouched.
  if ((stateRaw ?? '').startsWith('ga4:')) {
    const { redeemGa4Code } = await import('@/lib/ga4-oauth');
    const page = (title: string, body: string, ok: boolean) =>
      new NextResponse(
        `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">`
        + `<div style="font-family:system-ui,-apple-system,sans-serif;max-width:34rem;margin:12vh auto;padding:0 1.25rem;line-height:1.55">`
        + `<div style="font-size:2.5rem">${ok ? '&#9989;' : '&#9888;&#65039;'}</div>`
        + `<h1 style="font-size:1.35rem;margin:.4rem 0 .6rem">${title}</h1>`
        + `<p style="color:#444;margin:0 0 1.2rem">${body}</p>`
        + `<a href="${CRM_URL}" style="display:inline-block;background:#C9922C;color:#fff;padding:.7rem 1.2rem;border-radius:.5rem;text-decoration:none;font-weight:600">Open the CRM</a>`
        + `</div>`,
        { status: ok ? 200 : 400, headers: { 'Content-Type': 'text/html; charset=utf-8' } },
      );

    if (error) return page('Authorization cancelled', 'Google Analytics was not connected. You can tap the link again any time.', false);
    if (!code)  return page('Something went wrong', 'Google did not send an authorization code back. Try the link again.', false);

    const res = await redeemGa4Code(code, stateRaw ?? '');

    // Success, and "connected but the Data API is still off", both land back on
    // the Lead Attribution page. The panel reads live status, so it shows either
    // the connected badge or the one-tap "Enable the Analytics Data API" button
    // without any outcome needing to be threaded through the URL. CRMApp picks
    // the page up from the hash fragment.
    if (res.ok || res.reason === 'api_disabled') {
      return NextResponse.redirect(`${CRM_URL}/commercial#lead-attribution`);
    }

    // A genuine failure is worth explaining where it happened rather than
    // bouncing to a dashboard that just looks unchanged.
    return page('Could not connect', `Google Analytics was not connected: ${res.reason.replace(/[<>&]/g, '')}. You can tap Connect Google Analytics again on the Lead Attribution page.`, false);
  }

  // `state` is an HMAC-signed, expiring blob minted by /api/gmail/auth for the logged-in user (see lib/oauth-state).
  // Three independent checks must all pass before any token is stored:
  //   1. the signature + expiry are valid (so userId/bu/retry can't be forged or edited);
  //   2. the nonce in it matches the HttpOnly cookie set at the start of THIS browser's flow;
  //   3. the person logged in right now IS the user the state was minted for.
  // Check 3 is the one that stops account-linking: a forged callback can supply its own state and cookie, but it
  // cannot make the victim's session appear in the attacker's browser.
  const st = verifyOAuthState(stateRaw);
  const stateUserId = st?.uid ?? '';
  const stateBu     = st?.bu === 'commercial' || st?.bu === 'residential' ? st.bu : '';
  const isRetry     = st?.retry === true;
  const returnBase  = stateBu ? `${CRM_URL}/${stateBu}` : CRM_URL;

  if (error || !code || !stateUserId) {
    console.error('[gmail/callback] Missing params, bad state, or error:', { error, code: !!code, validState: !!st });
    return NextResponse.redirect(`${returnBase}?gmail=error&reason=${st ? 'oauth_denied' : 'bad_state'}`);
  }
  if (!nonceMatches(st!.nonce, req.cookies.get('gmail_oauth_nonce')?.value)) {
    console.error('[gmail/callback] OAuth state nonce mismatch — possible CSRF');
    return NextResponse.redirect(`${returnBase}?gmail=error&reason=bad_state`);
  }
  const sessionUser = await getCrmProfileUser(req);
  if (!sessionUser || sessionUser.id !== stateUserId) {
    console.error('[gmail/callback] Session user does not match the user this flow was started for');
    return NextResponse.redirect(`${returnBase}?gmail=error&reason=bad_state`);
  }

  // Service-role client — no SSR session cookie needed
  const supabase = createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
    { auth: { autoRefreshToken: false, persistSession: false } }
  );

  // Verify this userId exists in CRM + resolve their org for tenant isolation
  const { data: profile, error: profileErr } = await supabase
    .from('crm_profiles')
    .select('id, org_id')
    .eq('id', stateUserId)
    .maybeSingle();

  if (profileErr || !profile) {
    console.error('[gmail/callback] No CRM profile for userId:', stateUserId, profileErr);
    return NextResponse.redirect(`${returnBase}?gmail=error&reason=invalid_user`);
  }

  // Exchange code for tokens
  const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id:     process.env.GOOGLE_CLIENT_ID!,
      client_secret: process.env.GOOGLE_CLIENT_SECRET!,
      redirect_uri:  REDIRECT_URI,
      grant_type:    'authorization_code',
    }),
  });

  const tokens = await tokenRes.json();

  if (!tokenRes.ok || !tokens.access_token) {
    console.error('[gmail/callback] Token exchange failed:', { status: tokenRes.status, error: tokens?.error, description: tokens?.error_description });
    return NextResponse.redirect(`${returnBase}?gmail=error&reason=token_exchange`);
  }

  // Fetch the Gmail address for this token
  const profileRes = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
    headers: { Authorization: `Bearer ${tokens.access_token}` },
  });
  const gmailProfile = await profileRes.json();
  const gmailEmail   = gmailProfile.email as string | undefined;

  if (!gmailEmail) {
    console.error('[gmail/callback] Could not get Gmail email from profile');
    return NextResponse.redirect(`${returnBase}?gmail=error&reason=no_email`);
  }

  const expiresAt = new Date(Date.now() + (tokens.expires_in ?? 3600) * 1000).toISOString();
  const now       = new Date().toISOString();

  // Check if this (user_id, gmail_email) pair already exists
  const { data: existing } = await supabase
    .from('gmail_connections')
    .select('id')
    .eq('user_id', stateUserId)
    .eq('gmail_email', gmailEmail)
    .maybeSingle();

  if (existing) {
    // Refresh tokens on existing connection
    const updatePayload: Record<string, string> = {
      access_token: encryptToken(tokens.access_token),
      expires_at:   expiresAt,
      updated_at:   now,
    };
    if (tokens.refresh_token) updatePayload.refresh_token = encryptToken(tokens.refresh_token);

    const { error: updateErr } = await supabase
      .from('gmail_connections')
      .update(updatePayload)
      .eq('id', existing.id);

    if (updateErr) {
      console.error('[gmail/callback] Update error:', updateErr);
      return NextResponse.redirect(`${returnBase}?gmail=error&reason=db_update`);
    }

  } else {
    // New connection — needs a refresh_token
    if (!tokens.refresh_token) {
      console.error('[gmail/callback] No refresh_token for new connection — revoking stale grant');
      await fetch(`https://oauth2.googleapis.com/revoke?token=${tokens.access_token}`, { method: 'POST' }).catch(() => {});

      if (isRetry) {
        // Already retried once — give up and show a clear error
        console.error('[gmail/callback] Still no refresh_token after retry — giving up');
        return NextResponse.redirect(`${returnBase}?gmail=error&reason=no_refresh_token`);
      }

      // Auto-retry: go directly to Google OAuth (skip auth route to avoid session-cookie dependency).
      // After revocation, Google MUST issue a new refresh_token on the next consent.
      const { state: retryState, nonce: retryNonce } = signOAuthState({ uid: stateUserId, bu: stateBu, retry: true });
      const googleUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
      googleUrl.searchParams.set('client_id',     process.env.GOOGLE_CLIENT_ID!);
      googleUrl.searchParams.set('redirect_uri',  REDIRECT_URI);
      googleUrl.searchParams.set('response_type', 'code');
      googleUrl.searchParams.set('scope',         SCOPES);
      googleUrl.searchParams.set('access_type',   'offline');
      googleUrl.searchParams.set('prompt',        'consent');
      googleUrl.searchParams.set('login_hint',    gmailEmail);
      // Carry the retry flag + a fresh nonce so the retry's callback passes the CSRF check
      googleUrl.searchParams.set('state', retryState);
      const retryRes = NextResponse.redirect(googleUrl.toString());
      retryRes.cookies.set('gmail_oauth_nonce', retryNonce, {
        httpOnly: true, secure: true, sameSite: 'lax', path: '/api/gmail', maxAge: 600,
      });
      return retryRes;
    }

    const { error: insertErr } = await supabase
      .from('gmail_connections')
      .insert({
        user_id:       stateUserId,
        org_id:        profile.org_id,
        gmail_email:   gmailEmail,
        email:         gmailEmail,
        access_token:  encryptToken(tokens.access_token),
        refresh_token: encryptToken(tokens.refresh_token),
        expires_at:    expiresAt,
        updated_at:    now,
      });

    if (insertErr) {
      console.error('[gmail/callback] Insert error:', insertErr);
      return NextResponse.redirect(`${returnBase}?gmail=error&reason=db_insert`);
    }
  }

  const successRes = NextResponse.redirect(`${returnBase}?gmail=connected&account=${encodeURIComponent(gmailEmail)}`);
  successRes.cookies.delete('gmail_oauth_nonce'); // one-time use
  return successRes;
}
