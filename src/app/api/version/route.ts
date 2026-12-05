import { NextRequest, NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';

/**
 * GET /api/version?v=<the commit an open tab was built from>   ->   { current: boolean }
 *
 * After a deploy, a CRM tab that was already open keeps running the old screens until it is reloaded, and an old screen can talk
 * to the new server in a way it no longer understands. The tab asks this when you come back to it; `current: false` makes it show
 * "A new version is ready: Reload" (components/crm/VersionNotice.tsx). It answers only yes or no, so it gives nothing away, and it
 * sits outside /api/crm on purpose: no session work, no sign-in needed. Off Vercel (no commit known) everything is "current".
 */
export async function GET(req: NextRequest) {
  const mine = String(req.nextUrl.searchParams.get('v') ?? '').slice(0, 64);
  const live = process.env.VERCEL_GIT_COMMIT_SHA ?? '';
  return NextResponse.json({ current: !live || !mine || mine === live }, { headers: { 'Cache-Control': 'no-store, max-age=0' } });
}
