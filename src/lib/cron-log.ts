import { NextRequest, NextResponse } from 'next/server';
import { adminClient } from '@/lib/supabase-admin';
import { recordJobRun } from '@/lib/job-runs';
import { classifyRun, type CronKey } from '@/lib/cron-rules';

/**
 * Wrap a scheduled job's GET so every run signs the job log (crm_job_runs): worked / failed / did nothing, with
 * its counts. The job itself is not changed — this only reads its answer afterwards. Rules per job live in
 * src/lib/cron-rules.ts. The log is what the hourly watcher (src/lib/job-watch.ts) reads to tell the owner when
 * a job has failed, stopped, or produced nothing for too long.
 *
 * Usage in a route file:  async function run(req: NextRequest) { … }   export const GET = withJobLog('mls-sync', run);
 * Logging can never break or slow a job meaningfully: one small insert, every error swallowed.
 */
export function withJobLog(key: CronKey, handler: (req: NextRequest) => Promise<Response> | Response) {
  return async function GET(req: NextRequest): Promise<Response> {
    const at = new Date();   // taken at the start: some jobs run for minutes
    const dry = req.nextUrl?.searchParams.get('dry') === '1';
    let res: Response;
    try {
      res = await handler(req);
    } catch (e) {
      console.error(`[cron/${key}] crashed`, e);
      await write(key, { status: 500, body: {}, threw: e instanceof Error ? e.message : String(e), at, dry });
      return NextResponse.json({ error: 'Internal error' }, { status: 500 });
    }
    try {
      if (res.status !== 401) {
        let body: Record<string, unknown> = {};
        try { const j = await res.clone().json(); if (j && typeof j === 'object' && !Array.isArray(j)) body = j as Record<string, unknown>; } catch { /* not JSON: log by status only */ }
        await write(key, { status: res.status, body, at, dry });
      }
    } catch (e) { console.error(`[cron-log/${key}]`, e); }
    return res;
  };
}

async function write(key: CronKey, run: Parameters<typeof classifyRun>[1]): Promise<void> {
  try {
    const rec = classifyRun(key, run);
    if (rec) await recordJobRun(adminClient(), key, rec.ok, rec.summary, rec.detail);
  } catch (e) { console.error(`[cron-log/${key}]`, e); }
}
