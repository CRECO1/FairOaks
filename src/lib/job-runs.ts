import type { SupabaseClient } from '@supabase/supabase-js';

/** One line in the job log (table crm_job_runs) for the admin job panels and the hourly watcher. Best effort: never throws, and does nothing before the table exists. */
export async function recordJobRun(db: SupabaseClient, job: string, ok: boolean, summary: string, detail?: Record<string, unknown>): Promise<void> {
  try {
    // supabase-js reports a failed insert in `error` instead of throwing; say so, or a broken log looks like a stopped job.
    const { error } = await db.from('crm_job_runs').insert([{ job, ok, summary: summary.slice(0, 400), detail: detail ?? null }]);
    if (error) console.error(`[job-runs] could not log ${job}:`, error.message);
  } catch { /* the log must never break a job */ }
}
