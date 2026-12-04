/**
 * GET /api/cron/job-watch — hourly at :20. Reads the job log (crm_job_runs, signed by every scheduled job through
 * withJobLog) and tells the OWNER, by phone alert and email, when a job has failed, stopped, or produced nothing
 * for too long; also send-later emails that are stuck and a team Gmail connection that has died.
 *
 * One alert when a problem starts, one reminder a day while it lasts, one note when it is over. Phone alerts found
 * between 9 PM and 7 AM Central wait until morning; email does not. Rules: src/lib/job-watch-rules.ts.
 * `?dry=1` returns what it found and what it would send, sends nothing and remembers nothing.
 * Watched in turn by the 4 AM self-check and the 8 AM backup check (standInIfWatchLate). Secured with CRON_SECRET.
 */
import { safeEqual } from '@/lib/secret-compare';
import { NextRequest, NextResponse } from 'next/server';
import { adminClient } from '@/lib/supabase-admin';
import { runJobWatch } from '@/lib/job-watch';
import { withJobLog } from '@/lib/cron-log';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

async function run(req: NextRequest) {
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret || !safeEqual(req.headers.get('authorization'), `Bearer ${cronSecret}`)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const dry = req.nextUrl.searchParams.get('dry') === '1';
  return NextResponse.json(await runJobWatch(adminClient(), { dry }));
}

export const GET = withJobLog('job-watch', run);
