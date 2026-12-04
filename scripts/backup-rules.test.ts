// The nightly-backup rule shared by the phone alarm, the Backups panel and the dashboard card.
// Run: npx tsx scripts/backup-rules.test.ts
import assert from 'node:assert/strict';
import { backupProblem, backupRuns, dayState, failuresOf, partOf, type BackupRow } from '../src/lib/backup-rules';

const DOCS = 'documents copy: documents: full pass\ndocuments: rsync failed (exit 20): rsync(87295): error: poll: timeout';
const night = (date: string, id: number, docsFailed: boolean, extra: string[] = []): BackupRow[] => {
  const started_at = `${date}T08:30:01.394+00:00`;
  const rows: BackupRow[] = [{ id, started_at, ok: true, failed: [] }];
  if (docsFailed) rows.push({ id: id + 1, started_at, ok: false, failed: [...extra, DOCS] });
  return rows;
};
// The live log on 2026-12-03: the Documents copy failed Nov 27 to Dec 3 (seven backups), every main backup worked.
const LIVE: BackupRow[] = [
  ...night('2026-12-03', 37, true), ...night('2026-12-02', 35, true),
  ...night('2026-12-01', 33, true, ['file email-attachments/x/5_image.png: 544']),
  ...night('2026-11-30', 31, true), ...night('2026-11-29', 29, true), ...night('2026-11-28', 27, true), ...night('2026-11-27', 25, true),
  ...night('2026-11-26', 24, false), ...night('2026-11-25', 23, false),
];
const NOW = Date.parse('2026-12-03T14:00:00Z');   // the 8 AM Central check

// ── The blind spot: two rows share one start time, and the good one used to be the only one read ──
const p = backupProblem(LIVE, NOW);
assert.ok(p, 'a failed Documents copy is a problem even though the main backup row says ok');
assert.equal(p!.kind, 'failed');
assert.equal(p!.mainOk, true, 'the main CRM backup did finish');
assert.deepEqual(p!.parts, ['the second copy of the Documents folder']);
assert.equal(p!.streak, 7, 'seven backups in a row');
assert.equal(p!.sentence, 'The second copy of the Documents folder failed, the last 7 backups in a row. The main CRM backup itself finished.');
assert.ok(p!.sentence.length <= 240, 'fits a phone alert');
// The answer must not depend on which of the two rows the database happens to return first.
assert.deepEqual(backupProblem([...LIVE].reverse(), NOW), p);
assert.deepEqual(backupProblem([LIVE[1], LIVE[0], ...LIVE.slice(2)], NOW), p);
assert.equal(backupRuns(LIVE).length, 9, 'rows with one start time are one backup');
assert.equal(backupRuns(LIVE)[0].started_at.slice(0, 10), '2026-12-03', 'newest first');

// ── Healthy, missed, never ──
const good = [...night('2026-12-03', 3, false), ...night('2026-12-02', 2, false)];
assert.equal(backupProblem(good, NOW), null, 'every part worked');
assert.equal(backupProblem(good, Date.parse('2026-12-04T14:31:00Z'))?.kind, 'stale', 'no backup for more than 30 hours');
assert.equal(backupProblem(good, Date.parse('2026-12-04T14:29:00Z')), null, 'just under 30 hours is still fine');
assert.match(backupProblem(good, Date.parse('2026-12-05T08:31:00Z'))!.sentence, /^No backup in 48 hours/);
assert.equal(backupProblem([], NOW)?.kind, 'never');

// ── The main backup itself failed (one row, not ok) ──
const crash = backupProblem([{ id: 8, started_at: '2026-11-11T08:30:02.197+00:00', ok: false, failed: ['crash: terminated'] }, ...night('2026-11-10', 7, false)], Date.parse('2026-11-11T14:00:00Z'));
assert.equal(crash!.mainOk, false);
assert.equal(crash!.streak, 1);
assert.equal(crash!.sentence, 'The nightly CRM backup failed: the backup job itself (it crashed).');

// ── A different part failing does not extend the run of failures; a good night ends it ──
const mixed = [...night('2026-12-03', 5, true), { id: 4, started_at: '2026-12-02T08:30:00Z', ok: false, failed: ['crecotx backup: exit 1'] }, ...night('2026-12-01', 2, true)];
assert.equal(backupProblem(mixed, NOW)!.streak, 1, 'the night before failed for another reason');
assert.equal(backupProblem([...night('2026-12-03', 5, true), ...night('2026-12-02', 4, false), ...night('2026-12-01', 2, true)], NOW)!.streak, 1);

// ── Reading the failure text ──
assert.deepEqual(failuresOf({ started_at: 'x', ok: false, failed: '["a","b"]' }), ['a', 'b'], 'a JSON string is read as a list');
assert.deepEqual(failuresOf({ started_at: 'x', ok: false, failed: null }), []);
assert.equal(partOf('github/unas copy: unas: rsync of crm failed'), 'the copy to GitHub and the UNAS');
assert.equal(partOf('table crm_clients @0: 500'), 'a CRM table');
assert.equal(partOf('something new'), 'part of the backup');
const unnamed = backupProblem([{ id: 1, started_at: '2026-12-03T08:30:00Z', ok: false, failed: [] }], NOW)!;
assert.equal(unnamed.sentence, 'The nightly CRM backup failed: part of the backup.');

// ── The panel's 14-night strip ──
assert.equal(dayState(night('2026-12-03', 1, false)), 'ok');
assert.equal(dayState(night('2026-12-03', 1, true)), 'part', 'main backup worked, a later step failed: amber, not green');
assert.equal(dayState([{ started_at: 'x', ok: false, failed: ['crash: terminated'] }]), 'fail');

console.log('backup-rules: ok');
