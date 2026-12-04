/**
 * GET /api/cron/backup-watch — daily, 8 AM Central. Checks the nightly CRM backup (crm_backup_runs,
 * written by the owner's Mac at 2:30 AM) and sends the OWNER a phone alert if any part of the last backup
 * failed or no run has reported in 30+ hours (Mac asleep/off, job stopped). Silent when all is well.
 * Super admins only; ignores per-device categories because a missed backup should always reach the owner.
 * `?dry=1` returns what it would say and sends nothing. Secured with CRON_SECRET.
 *
 * A backup can write two rows with the same start time (main backup, then a failed later step), so the rule
 * reads every row of the newest backup — see src/lib/backup-rules.ts.
 */
import { safeEqual } from '@/lib/secret-compare';
import { NextRequest, NextResponse } from 'next/server';
import { adminClient } from '@/lib/supabase-admin';
import { sendPushToProfiles, superAdminIds } from '@/lib/push';
import { backupProblem, type BackupRow } from '@/lib/backup-rules';
import { withJobLog } from '@/lib/cron-log';
import { standInIfWatchLate } from '@/lib/job-watch';

async function run(req: NextRequest) {
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret || !safeEqual(req.headers.get('authorization'), `Bearer ${cronSecret}`)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const dry = req.nextUrl.searchParams.get('dry') === '1';
  const db = adminClient();
  const { data, error } = await db
    .from('crm_backup_runs')
    .select('id, started_at, ok, failed')
    .order('started_at', { ascending: false })
    .order('id', { ascending: false })
    .limit(60);
  if (error) { console.error('[backup-watch]', error); return NextResponse.json({ error: 'Internal error' }, { status: 500 }); }

  // Who watches the watcher: this job runs in daylight, so if the hourly job watch has gone quiet, run it from here
  // (its phone alerts are held overnight, and the 4 AM self-check can only send its email).
  let watch: string | null = null;
  if (!dry) { try { watch = await standInIfWatchLate(db); } catch (e) { console.error('[backup-watch] job watch stand-in', e); } }

  const found = backupProblem((data ?? []) as BackupRow[], Date.now());
  if (!found) return NextResponse.json({ ok: true, alerted: false, dry, ...(watch ? { watch } : {}) });
  const problem = found.sentence;
  if (dry) return NextResponse.json({ ok: false, alerted: false, dry: true, problem, kind: found.kind, streak: found.streak });

  const r = await sendPushToProfiles(await superAdminIds(db), {
    title: 'CRM backup needs attention',
    body: problem,
    url: '/crm',
    tag: 'backup-watch',
    category: 'mentions',
    businessUnit: 'commercial',
  }, { ignoreCategory: true, db });
  return NextResponse.json({ ok: false, alerted: true, problem, ...r, ...(watch ? { watch } : {}) });
}

export const GET = withJobLog('backup-watch', run);
