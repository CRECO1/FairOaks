import { NextRequest, NextResponse } from 'next/server';
import { getCrmContext, unauthorized, isAdminRole, isSuperAdminRole } from '@/lib/crm-auth';
import { adminClient } from '@/lib/supabase-admin';
import { jobHealth } from '@/lib/job-health';
import { findProblems } from '@/lib/job-watch';
import { compose } from '@/lib/job-watch-rules';

export const dynamic = 'force-dynamic';

/**
 * GET /api/crm/job-runs — admins: every scheduled tagging job with its last runs, whether it is on schedule / late / failed / never run, and the last time it did
 * something for real (an alert reached a phone, a draft was saved, a call was tagged). Empty until the log table exists.
 *
 * `?group=all` — OWNER ONLY (super_admin): every scheduled job plus `problems`, what needs a look right now in plain words (the dashboard card and the
 * System health window). Worked out on request from the logs, not by a scheduled job, so it still answers when every scheduled job has stopped.
 * `&brief=1` returns only `problems`.
 */
export async function GET(req: NextRequest) {
  const ctx = await getCrmContext(req);
  if (!ctx) return unauthorized();
  if (!isAdminRole(ctx.role)) return NextResponse.json({ error: 'Admins only' }, { status: 403 });
  const sp = req.nextUrl.searchParams;
  if (sp.get('group') !== 'all') {
    return NextResponse.json({ jobs: (await jobHealth(adminClient())).map(({ real, ...j }) => { void real; return j; }) });
  }
  if (!isSuperAdminRole(ctx.role)) return NextResponse.json({ error: 'Owner only' }, { status: 403 });
  try {
    const db = adminClient(), now = Date.now();
    const jobs = await jobHealth(db, now, 'all');
    const problems = compose(await findProblems(db, now, jobs), now).map(({ key, label, kind, sentence }) => ({ key, label, kind, sentence }));
    if (sp.get('brief') === '1') return NextResponse.json({ problems });
    return NextResponse.json({ jobs: jobs.map(({ real, ...j }) => { void real; return j; }), problems });
  } catch (e) {
    console.error('[job-runs]', e);
    return NextResponse.json({ error: 'Could not read the job log' }, { status: 500 });
  }
}
