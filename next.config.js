// `next dev` compiles modules through eval() for hot-module replacement, so the
// dev server renders a blank page under a CSP without 'unsafe-eval'. This is
// gated on NODE_ENV so it can never reach a built artifact: `next build` and
// `next start` both run with NODE_ENV=production, as does Vercel.
const isDev = process.env.NODE_ENV === 'development';
const devScriptSrc = isDev ? " 'unsafe-eval'" : '';

// Security headers for production
const securityHeaders = [
  {
    key: 'X-DNS-Prefetch-Control',
    value: 'on',
  },
  {
    key: 'Strict-Transport-Security',
    value: 'max-age=63072000; includeSubDomains; preload',
  },
  {
    key: 'X-Frame-Options',
    value: 'SAMEORIGIN',
  },
  {
    key: 'X-Content-Type-Options',
    value: 'nosniff',
  },
  {
    key: 'X-XSS-Protection',
    value: '1; mode=block',
  },
  {
    key: 'Referrer-Policy',
    value: 'origin-when-cross-origin',
  },
  {
    key: 'Permissions-Policy',
    value: 'camera=(), microphone=(), geolocation=()',
  },
  {
    // Content-Security-Policy — baseline policy. Adjust as integrations are added.
    key: 'Content-Security-Policy',
    value: [
      "default-src 'self'",
      // Scripts: self + inline (Next.js hydration requires unsafe-inline) + GTM/GA/Maps
      // NOTE: 'unsafe-eval' stays out of every built artifact — Next.js production
      // builds do not require it. It is appended for `next dev` only (see devScriptSrc
      // above), because HMR evaluates modules through eval(). Do not add it here
      // unconditionally; if a dependency needs it in production, justify it explicitly.
      `script-src 'self' 'unsafe-inline'${devScriptSrc} https://www.googletagmanager.com https://www.google-analytics.com https://ssl.google-analytics.com https://*.clarity.ms https://maps.googleapis.com https://maps.gstatic.com https://www.recaptcha.net https://www.gstatic.com https://recaptcha.google.com`,
      // Styles: self + inline (Tailwind/CSS-in-JS) + Google Fonts
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
      // Images: allow any https source + data URIs (listing photos, Supabase storage) +
      // blob: URLs (the off-main-thread PDF renderer paints pages to blob-backed <img> —
      // e.g. the public /sign page, which falls through to this baseline CSP, not the
      // middleware one). blob: refs point only to in-memory data the page itself created.
      "img-src 'self' data: blob: https: https://maps.googleapis.com https://maps.gstatic.com https://*.ggpht.com https://streetviewpixels-pa.googleapis.com",
      // Fonts: self + Google Fonts
      "font-src 'self' https://fonts.gstatic.com",
      // Connect: self + Supabase + Google APIs + Resend + ATTOM + Analytics
      "connect-src 'self' https://*.supabase.co https://*.supabase.in wss://*.supabase.co https://www.googleapis.com https://gmail.googleapis.com https://oauth2.googleapis.com https://api.attomdata.com https://resend.com https://maps.googleapis.com https://maps.gstatic.com https://www.google-analytics.com https://analytics.google.com https://stats.g.doubleclick.net https://www.googletagmanager.com https://*.clarity.ms https://api-sabor.connectmls.com https://api.resend.com https://graph.facebook.com https://api.linkedin.com https://api.twitter.com https://accounts.google.com",
      // Frames: same origin only (CRM embeds) + reCAPTCHA v3 challenge/badge iframe
      "frame-src 'self' https://www.recaptcha.net https://www.google.com https://recaptcha.google.com",
      // Forms: self only
      "form-action 'self'",
      // Objects: none
      "object-src 'none'",
      // Base URI: self only
      "base-uri 'self'",
      // Who may frame us. X-Frame-Options: SAMEORIGIN already says this, but that
      // is the legacy header — frame-ancestors is what modern browsers honour, and
      // CSP wins where both are present. Same policy either way, so this closes the
      // gap without changing behaviour. 'self', not 'none': the CRM embeds its own pages.
      "frame-ancestors 'self'",
    ].join('; '),
  },
];

/** @type {import('next').NextConfig} */
const nextConfig = {
  // The deployed commit, baked into the screens at build time. An open CRM tab compares it with what the server is running now
  // (/api/version) and offers "Reload" after a deploy (components/crm/VersionNotice.tsx). Empty off Vercel: the notice is then off.
  env: { NEXT_PUBLIC_BUILD_ID: process.env.VERCEL_GIT_COMMIT_SHA ?? '' },
  images: {
    remotePatterns: [
      {
        protocol: 'https',
        hostname: 'images.unsplash.com',
      },
      {
        // Supabase Storage — agent photos, listing images, etc. (our project only: a wildcard would let anyone with
        // their own Supabase project use /_next/image as an open image proxy)
        protocol: 'https',
        hostname: 'bnqdzgypesoythpbeujk.supabase.co',
      },
      {
        protocol: 'https',
        hostname: '**.supabase.in',
      },
      {
        // SABOR / ConnectMLS listing photos
        protocol: 'https',
        hostname: '**.connectmls.com',
      },
      {
        // SABOR media CDN (alternate hostnames)
        protocol: 'https',
        hostname: '**.sabor.com',
      },
      {
        // The SABOR listing-photo CDN. Measured from the live listings table: every one of ~820k listing image
        // URLs is on sabor-assets.cdn-connectmls.com — note "cdn-connectmls.com" (hyphen) is NOT matched by
        // `**.connectmls.com` above, which is why the old catch-all below was silently doing the work.
        protocol: 'https',
        hostname: '**.cdn-connectmls.com',
      },
      {
        // The brokerages' own sites (CRECO / Fair Oaks / Plaza) — logos, team photos.
        protocol: 'https',
        hostname: 'www.crecotx.com',
      },
      {
        protocol: 'https',
        hostname: 'www.fairoaksrealtygroup.com',
      },
      {
        protocol: 'https',
        hostname: 'fairoaksranchplaza.com',
      },
      // No catch-all (`hostname: '**'`): it let any visitor make /_next/image fetch and decode an image from ANY
      // https host (cost abuse, and the parser attack surface of the image-optimizer advisories). To use a new
      // image host with next/image, add it here explicitly.
    ],
  },
  reactStrictMode: true, // Enable for better security and debugging
  poweredByHeader: false, // don't advertise the framework
  experimental: {
    reactCompiler: false,
  },
  // @napi-rs/canvas is a native module (used to rebuild PDF pages as images for permanent redaction in the Copilot's
  // edit_file): load it from node_modules at runtime instead of bundling it, and ship it plus pdf.js's standard
  // font files with that route (nothing in the code imports them statically, so tracing can't see them).
  serverExternalPackages: ['sharp', 'graphql', '@napi-rs/canvas'],
  outputFileTracingIncludes: {
    '/api/crm/assistant': ['./node_modules/pdfjs-dist/standard_fonts/**/*', './node_modules/@napi-rs/canvas*/**/*'],
    // E-Sign Auto-place reads the PDF's text with the same pdf.js — it needs the canvas module (pdf.js polyfills DOMMatrix from it) and the fonts too.
    '/api/crm/esign-autoplace': ['./node_modules/pdfjs-dist/standard_fonts/**/*', './node_modules/@napi-rs/canvas*/**/*'],
  },

  // Add security headers to all routes
  async headers() {
    const NOINDEX = [{ key: 'X-Robots-Tag', value: 'noindex, nofollow' }];
    return [
      {
        source: '/:path*',
        headers: securityHeaders,
      },
      // Private surfaces: never indexed, even when a URL is linked from elsewhere
      // (robots.txt only stops crawling, not indexing of a linked URL).
      // The service worker must never be served stale, or a fix to it takes days to reach agents' phones.
      // Signed-in API responses must never be stored by a shared cache / proxy.
      { source: '/api/crm/:path*', headers: [{ key: 'Cache-Control', value: 'private, no-store' }] },
      { source: '/api/gmail/:path*', headers: [{ key: 'Cache-Control', value: 'private, no-store' }] },
      { source: '/api/action-plans/:path*', headers: [{ key: 'Cache-Control', value: 'private, no-store' }] },
      { source: '/api/calendar/:path*', headers: [{ key: 'Cache-Control', value: 'private, no-store' }] },
      { source: '/crm-sw.js', headers: [{ key: 'Cache-Control', value: 'no-cache, no-store, must-revalidate' }] },
      { source: '/crm', headers: NOINDEX },
      { source: '/crm/:path*', headers: NOINDEX },
      { source: '/sign/:path*', headers: NOINDEX },
      { source: '/secure/:path*', headers: [...NOINDEX, { key: 'Cache-Control', value: 'private, no-store' }] },
      { source: '/api/secure-upload/:path*', headers: [{ key: 'Cache-Control', value: 'private, no-store' }] },
      { source: '/signup', headers: NOINDEX },
      { source: '/signup/:path*', headers: NOINDEX },
      { source: '/admin', headers: NOINDEX },
      { source: '/admin/:path*', headers: NOINDEX },
      { source: '/manage', headers: NOINDEX },
      { source: '/manage/:path*', headers: NOINDEX },
      { source: '/api/:path*', headers: NOINDEX },
      { source: '/billing/:path*', headers: NOINDEX },
      { source: '/client/:path*', headers: NOINDEX },
    ];
  },
};

export default nextConfig;
