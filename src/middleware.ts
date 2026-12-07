import { NextResponse } from 'next/server';
import { resolveClientIp } from '@/lib/client-ip';
import type { NextFetchEvent, NextRequest } from 'next/server';
import { updateSession } from '@/lib/supabase/middleware';
import { validateCsrf } from '@/lib/csrf';
import { isAutomationUA } from '@/lib/automation-ua';
import { matchCrawler, logCrawlerHit } from '@/lib/crawler-hits';
import { safeEqualEdge } from '@/lib/secret-compare-edge';

// The matcher below covers every page (the crawler tracker needs to see them
// all), but session refresh, CSRF and the middleware security headers still
// apply ONLY to the routes they always covered. Everything else passes through
// untouched — public pages get their headers from next.config.js.
const sessionPrefixes = [
  '/crm', '/admin',
  '/api/campaigns', '/api/crm', '/api/action-plans', '/api/gmail', '/api/calendar',
  '/api/auth/social',
];
const sessionExact = ['/api/smart-lists', '/api/mls/sync', '/api/attom'];

/**
 * The CRM client authenticates every API call with a Bearer token, and each
 * route validates that token itself (getCrmUser). updateSession() below only
 * refreshes the *cookie* session, and costs a Supabase Auth round trip from the
 * edge region (iad1 → us-west-2) on every request, so a call that carries a
 * live Bearer token skips it. No route reads the cookie session while a Bearer
 * validates. The `exp` claim is only read to decide whether the refresh can be
 * skipped (the route still verifies the token); an expired or unreadable token,
 * and any request without one, gets the refresh exactly as before.
 */
function hasLiveBearerToken(request: NextRequest): boolean {
  const m = /^Bearer\s+([\w-]+\.([\w-]+)\.[\w-]+)$/i.exec(request.headers.get('authorization') ?? '');
  if (!m) return false;
  try {
    const b64 = m[2].replace(/-/g, '+').replace(/_/g, '/');
    const claims = JSON.parse(atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4))) as { exp?: number };
    return typeof claims.exp === 'number' && claims.exp - Date.now() / 1000 > 30;
  } catch {
    return false;
  }
}

function isSessionRoute(pathname: string): boolean {
  return sessionExact.includes(pathname)
    || sessionPrefixes.some(r => pathname === r || pathname.startsWith(`${r}/`));
}

// App shells that must receive the security headers / CSP below, but must NOT be
// gated here. /crm keeps its session in cookies (@supabase/ssr) while /admin
// keeps its in localStorage (plain supabase-js), which middleware cannot see —
// a redirect on a missing cookie would lock legitimately signed-in admins out.
// Both shells gate themselves client-side and, more importantly, every piece of
// data behind them comes from an authenticated API route plus RLS.
const headerOnlyRoutes = ['/crm', '/admin'];

// API routes that need session refresh + CSRF protection
const apiSessionRoutes = [
  '/api/campaigns',
  '/api/action-plans',
  '/api/smart-lists',
  '/api/gmail',
  '/api/attom',
  '/api/calendar',
  // The CRM API authenticates with a Bearer token (validateCsrf lets those through untouched), but getCrmUser also
  // falls back to the cookie session. A cookie-only, state-changing request from another site must therefore be
  // refused here — it used to be exempt from this check entirely.
  '/api/crm',
];

// API routes that need session refresh but have their own auth — skip CSRF
// (MLS sync uses an internal key)
const apiSessionNoCsrfRoutes = [
  '/api/mls/sync',
];

// How the CRM app's pages (/crm/**) treat inline scripts.
//   'enforce' : only scripts carrying this request's one-time nonce (Next.js stamps its own scripts with it) or loaded from this site run,
//               so injected markup with an inline <script> or an onerror= handler does nothing. This is the normal setting.
//   'report'  : the old policy (inline allowed) protects and the strict one only reports to /api/csp-report. Useful locally, but NOT a faithful
//               dry run on Vercel: there the response's own policy header is what Next.js reads for the nonce, and in this mode it carries none.
// To roll back an unexpected problem quickly: set this to 'report' (or revert the commit) and push.
const CRM_CSP_MODE: 'report' | 'enforce' = process.env.CRM_CSP_MODE === 'report' ? 'report' : 'enforce';

const SCRIPT_HOSTS = 'https://maps.googleapis.com https://www.googletagmanager.com https://www.google-analytics.com https://ssl.google-analytics.com https://*.clarity.ms https://www.recaptcha.net https://recaptcha.google.com';

function cspFor(nonce?: string): string {
  return [
    "default-src 'self'",
    nonce ? `script-src 'self' 'nonce-${nonce}' ${SCRIPT_HOSTS}` : `script-src 'self' 'unsafe-inline' ${SCRIPT_HOSTS}`,
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' data: https://fonts.gstatic.com",
    "img-src 'self' data: blob: https:",
    "connect-src 'self' https://*.supabase.co wss://*.supabase.co https://api.resend.com https://api-sabor.connectmls.com https://maps.googleapis.com https://vitals.vercel-insights.com https://www.google-analytics.com https://analytics.google.com https://stats.g.doubleclick.net https://www.googletagmanager.com https://*.clarity.ms https://graph.facebook.com https://api.linkedin.com https://api.twitter.com https://accounts.google.com https://www.googleapis.com https://oauth2.googleapis.com",
    "frame-src 'self' https://www.google.com https://recaptcha.google.com https://www.recaptcha.net",
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'self'",
  ].join('; ');
}

// Security headers applied to every response. With a nonce (the CRM app pages) the strict, nonce-based script policy is used per CRM_CSP_MODE.
function withSecurityHeaders(res: NextResponse, nonce?: string): NextResponse {
  res.headers.set('X-Frame-Options', 'SAMEORIGIN');
  res.headers.set('X-Content-Type-Options', 'nosniff');
  res.headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.headers.set('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');
  res.headers.set('Strict-Transport-Security', 'max-age=63072000; includeSubDomains; preload');
  if (nonce && CRM_CSP_MODE === 'enforce') {
    res.headers.set('Content-Security-Policy', `${cspFor(nonce)}; report-uri /api/csp-report`);
  } else {
    res.headers.set('Content-Security-Policy', cspFor());
    if (nonce) res.headers.set('Content-Security-Policy-Report-Only', `${cspFor(nonce)}; report-uri /api/csp-report`);
  }
  return res;
}

// The public signing and secure-upload pages (/sign/**, /secure/**): the strict script rule in WATCH-ONLY mode (Dec 2026).
// These pages do not get this file's headers at all (they are not session routes); what the browser ENFORCES on them is the
// baseline policy in next.config.js, and this leaves that exactly as it was. All that is added is a Report-Only header holding
// only the script rule: a script the strict rule would have stopped is reported to /api/csp-report and still runs, so nothing can
// break for a client who is signing or uploading. 'report-sample' puts the first characters of the script in the report; that is
// how Next.js's own inline scripts (they start "self.__next_f" and carry the nonce once the rule is enforced; where the host does
// not pass the request copy below through, they are not stamped in this mode) are told apart from a real problem.
// Enforcing comes later, after clean weeks of reports.
const WATCH_ONLY_PAGES = /^\/(sign|secure)(\/|$)/;
function watchedPage(request: NextRequest): NextResponse {
  const nonce = btoa(crypto.randomUUID());
  const watch = `script-src 'self' 'nonce-${nonce}' 'report-sample' ${SCRIPT_HOSTS} https://maps.gstatic.com https://www.gstatic.com; report-uri /api/csp-report`;
  const headers = new Headers(request.headers);
  headers.set('x-nonce', nonce);
  headers.set('content-security-policy-report-only', watch);   // Next.js reads the nonce from here and stamps its own scripts with it
  const res = NextResponse.next({ request: { headers } });
  res.headers.set('Content-Security-Policy-Report-Only', watch);
  return res;
}

/** A CRM app page: a fresh nonce goes into the policy AND into the request, which is how Next.js learns to stamp its own inline scripts. */
function crmShell(request: NextRequest): NextResponse {
  const nonce = btoa(crypto.randomUUID());
  const headers = new Headers(request.headers);
  headers.set('x-nonce', nonce);
  // Next.js takes the nonce from the policy header it is given (on Vercel, the response's own header). The request copy is set too for hosts that
  // honour request-header overrides. What the BROWSER enforces is decided by the response headers in withSecurityHeaders.
  headers.set('content-security-policy', cspFor(nonce));
  return withSecurityHeaders(NextResponse.next({ request: { headers } }), nonce);
}

// ─── Expired listings → 410 Gone ─────────────────────────────────────────────
// SABOR's IDX feed drops a listing entirely once it sells, expires or is
// withdrawn, so its /listings/<address>-<ListingId> URL can never resolve again.
// Answer 410 (not a 404, not a redirect): it tells Google/Bing/AI crawlers the
// page is permanently gone so they drop it fastest, and stops them re-crawling
// it hundreds of times a day. Visitors still get the "no longer on the market"
// page with active alternatives (the body of /listing-unavailable).
const LISTING_PATH = /^\/listings\/([^/]+)$/;

// Security headers next.config.js sets on the page — carried onto the 410.
const COPIED_HEADERS = [
  'content-security-policy', 'x-frame-options', 'x-content-type-options',
  'referrer-policy', 'permissions-policy', 'strict-transport-security',
];

const GONE_FALLBACK_HTML = '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Listing No Longer Available | Fair Oaks Realty Group</title></head><body style="font-family:system-ui,sans-serif;max-width:40rem;margin:4rem auto;padding:0 1rem;text-align:center"><h1>This listing is no longer on the market</h1><p>It has sold or been taken off the market.</p><p><a href="/listings">Browse active listings</a></p></body></html>';

async function goneListingResponse(request: NextRequest): Promise<NextResponse | null> {
  if (request.method !== 'GET' && request.method !== 'HEAD') return null;
  const match = request.nextUrl.pathname.match(LISTING_PATH);
  if (!match) return null;

  // Same parse as listings/[slug]/page.tsx. A slug without a ListingId (old
  // pre-IDX URLs like /listings/modern-farmhouse-retreat) can never resolve.
  const listingId = match[1].match(/-(\d{5,})$/)?.[1];
  if (listingId) {
    try {
      const res = await fetch(new URL(`/api/listings/exists?id=${listingId}`, request.url), {
        signal: AbortSignal.timeout(2500),
      });
      if (!res.ok) return null;                 // lookup failed — let the page decide
      const { exists } = await res.json() as { exists?: boolean };
      if (exists !== false) return null;        // live listing, or an unclear answer
    } catch {
      return null;
    }
  }

  const headers = new Headers({
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'public, max-age=300',
    'X-Robots-Tag': 'noindex',
  });
  let body = GONE_FALLBACK_HTML;
  try {
    const page = await fetch(new URL('/listing-unavailable', request.url), {
      signal: AbortSignal.timeout(4000),
    });
    if (page.ok) {
      body = await page.text();
      for (const h of COPIED_HEADERS) {
        const v = page.headers.get(h);
        if (v) headers.set(h, v);
      }
    }
  } catch {
    // fall back to the minimal page — still a 410
  }
  return new NextResponse(body, { status: 410, headers });
}

// Pages that serve agent-authored HTML on the app origin: scripts and same-origin access are switched off at the browser.
const SANDBOX_CSP = "sandbox; default-src 'none'; img-src https: data:; style-src 'unsafe-inline'; font-src https: data:";
const SANDBOXED_PATHS = new Set(['/api/campaigns/market-report-preview']);

export async function middleware(request: NextRequest, event: NextFetchEvent) {
  const res = await handle(request);
  if (SANDBOXED_PATHS.has(request.nextUrl.pathname)) res.headers.set('Content-Security-Policy', SANDBOX_CSP);

  const bot = matchCrawler(request.headers.get('user-agent'));
  if (bot) {
    // Pass-through responses are rendered by the app after middleware, so their
    // status isn't known here; record it only when middleware answered itself.
    const passedThrough = res.headers.has('x-middleware-next') || res.headers.has('x-middleware-rewrite');
    event.waitUntil(logCrawlerHit({
      bot_name: bot,
      path: request.nextUrl.pathname,            // no query string: keeps tokens/emails out
      status: passedThrough ? null : res.status,
      user_agent: request.headers.get('user-agent') ?? '',
      host: request.headers.get('host'),
    }));
  }
  return res;
}

/**
 * The CRM is for people in a browser. Headless browsers, automation drivers,
 * HTTP libraries and crawlers are turned away from the CRM shell and its API
 * before any route runs. The copilot's own server-to-server calls carry the
 * shared secret and pass. Public site pages are untouched.
 */
function automationBlocked(request: NextRequest, pathname: string): NextResponse | null {
  const isCrm = pathname === '/crm' || pathname.startsWith('/crm/') || pathname.startsWith('/api/crm');
  if (!isCrm) return null;
  const internal = request.headers.get('x-crm-internal');
  if (safeEqualEdge(internal, process.env.CRON_SECRET)) return null;
  if (!isAutomationUA(request.headers.get('user-agent'))) return null;
  console.warn('[middleware] automated client blocked', { path: pathname, ua: request.headers.get('user-agent'), ip: resolveClientIp(request.headers) });
  return withSecurityHeaders(new NextResponse('Forbidden', { status: 403, headers: { 'X-Robots-Tag': 'noindex, nofollow' } }));
}

async function handle(request: NextRequest): Promise<NextResponse> {
  const { pathname } = request.nextUrl;

  const blocked = automationBlocked(request, pathname);
  if (blocked) return blocked;

  const gone = await goneListingResponse(request);
  if (gone) return gone;

  // Signing and secure-upload pages: everything as before, plus the strict script rule in watch-only mode.
  if (WATCH_ONLY_PAGES.test(pathname) && !isSessionRoute(pathname)) return watchedPage(request);

  if (!isSessionRoute(pathname)) return NextResponse.next();

  // Check for Supabase env vars — skip if not configured
  if (!process.env.NEXT_PUBLIC_SUPABASE_URL || !process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY) {
    return withSecurityHeaders(NextResponse.next());
  }

  // Routes with session refresh + CSRF
  const isApiSessionRoute = apiSessionRoutes.some(route => pathname.startsWith(route));
  if (isApiSessionRoute) {
    const csrfResult = validateCsrf(request);
    if (csrfResult) {
      // If it's a NextResponse (e.g. fail-closed 403), return it directly; otherwise generic 403
      if (csrfResult instanceof NextResponse) return csrfResult;
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }
    if (hasLiveBearerToken(request)) return withSecurityHeaders(NextResponse.next());
    try {
      const { supabaseResponse } = await updateSession(request);
      return withSecurityHeaders(supabaseResponse);
    } catch {
      return withSecurityHeaders(NextResponse.next());
    }
  }

  // Routes with session refresh only (own auth handles security — no CSRF needed)
  const isNoCsrfRoute = apiSessionNoCsrfRoutes.some(route => pathname.startsWith(route));
  if (isNoCsrfRoute) {
    if (hasLiveBearerToken(request)) return withSecurityHeaders(NextResponse.next());
    try {
      const { supabaseResponse } = await updateSession(request);
      return withSecurityHeaders(supabaseResponse);
    } catch {
      return withSecurityHeaders(NextResponse.next());
    }
  }

  // The CRM app pages get the nonce-based script policy (never an auth redirect: the app gates itself).
  if (pathname === '/crm' || pathname.startsWith('/crm/')) return crmShell(request);

  // App shells: security headers only, never an auth redirect (see above).
  if (headerOnlyRoutes.some(route => pathname.startsWith(route))) {
    return withSecurityHeaders(NextResponse.next());
  }

  // Everything else: security headers only.
  return withSecurityHeaders(NextResponse.next());
}

export const config = {
  matcher: [
    // Everything except build assets and static media. Text/XML files stay in
    // (robots.txt, sitemap.xml, llms.txt) — those are what crawlers fetch.
    '/((?!_next/static|_next/image|.*\\.(?:png|jpe?g|gif|svg|webp|avif|ico|css|js|mjs|map|woff2?|ttf|otf|mp4|webm)$).*)',
  ],
};
