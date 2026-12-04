// Pure rules for reading the nightly backup log (crm_backup_runs). Shared by the phone alarm (cron/backup-watch),
// the owner's Backups panel and the dashboard card, so all three always agree. No imports: safe in the browser.
//
// One backup can write TWO rows with the same start time: the Mac reports the main CRM backup as soon as it is
// safe, then reports again if a later step (the long Documents copy to the UNAS) failed. Reading only "the newest
// row" kept picking the good one and hid seven failed Documents copies in a row (found 2026-12-03).

export type BackupRow = { id?: number | null; started_at: string; ok: boolean; failed?: unknown };
export type BackupRun = { started_at: string; ok: boolean; mainOk: boolean; failures: string[]; parts: string[] };
export type BackupProblem = { kind: 'never' | 'failed' | 'stale'; sentence: string; parts: string[]; streak: number; mainOk: boolean };

// The Mac script labels each failure with what it was doing ("documents copy: rsync failed…").
const PARTS: [RegExp, string][] = [
  [/^documents copy/i, 'the second copy of the Documents folder'],
  [/^github\/unas copy/i, 'the copy to GitHub and the UNAS'],
  [/^crecotx backup/i, 'the crecotx.com website backup'],
  [/^table /i, 'a CRM table'],
  [/^file /i, 'a stored file'],
  [/^crash/i, 'the backup job itself (it crashed)'],
];

export function failuresOf(row: BackupRow): string[] {
  let f: unknown = row.failed;
  if (typeof f === 'string') { try { f = JSON.parse(f); } catch { f = f ? [f] : []; } }
  return Array.isArray(f) ? f.map(x => String(x)).filter(Boolean) : [];
}

export function partOf(failure: string): string {
  const hit = PARTS.find(([re]) => re.test(failure.trim()));
  return hit ? hit[1] : 'part of the backup';
}

const uniq = (a: string[]) => a.filter((x, i) => a.indexOf(x) === i);
const list = (a: string[]) => a.length <= 1 ? (a[0] ?? '') : `${a.slice(0, -1).join(', ')} and ${a[a.length - 1]}`;
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** Rows grouped into backups (same start time = same backup), newest first. A backup is ok only if every row is. */
export function backupRuns(rows: BackupRow[]): BackupRun[] {
  const by = new Map<string, BackupRow[]>();
  for (const r of rows) { const k = String(r.started_at); by.set(k, [...(by.get(k) ?? []), r]); }
  return [...by.entries()]
    .map(([started_at, rs]) => {
      const failures = uniq(rs.filter(r => !r.ok).flatMap(failuresOf));
      const ok = rs.every(r => r.ok);
      return { started_at, ok, mainOk: rs.some(r => r.ok), failures, parts: ok ? [] : uniq(failures.map(partOf)) };
    })
    .sort((a, b) => Date.parse(b.started_at) - Date.parse(a.started_at));
}

/** What is wrong with the backup right now, in one plain sentence, or null when all is well. */
export function backupProblem(rows: BackupRow[], now: number, staleHours = 30): BackupProblem | null {
  const runs = backupRuns(rows);
  const last = runs[0];
  if (!last) return { kind: 'never', sentence: 'No backup has reported in yet.', parts: [], streak: 0, mainOk: false };
  if (!last.ok) {
    // How many backups in a row had the same part fail (or failed at all, when the part is not named).
    let streak = 0;
    for (const r of runs) { if (r.ok || (last.parts.length && !r.parts.some(p => last.parts.includes(p)))) break; streak++; }
    const again = streak > 1 ? `, the last ${streak} backups in a row` : '';
    const what = last.parts.length ? list(last.parts) : 'part of the backup';
    const sentence = last.mainOk
      ? `${cap(what)} failed${again}. The main CRM backup itself finished.`
      : `The nightly CRM backup failed${again}: ${what}.`;
    return { kind: 'failed', sentence, parts: last.parts, streak, mainOk: last.mainOk };
  }
  const hours = (now - Date.parse(last.started_at)) / 36e5;
  if (hours > staleHours) return { kind: 'stale', sentence: `No backup in ${Math.floor(hours)} hours — the Mac may be asleep or off.`, parts: [], streak: 0, mainOk: false };
  return null;
}

/** One calendar day on the panel's strip: every run good, the main backup good but a later part failed, or nothing good. */
export function dayState(rows: BackupRow[]): 'ok' | 'part' | 'fail' {
  if (rows.every(r => r.ok)) return 'ok';
  return rows.some(r => r.ok) ? 'part' : 'fail';
}
