// The job-log wrapper must never change or break the job it wraps, even when the log itself cannot be written.
// SAFE BY DESIGN: the database address is pointed at a closed local port before anything loads, so this test
// cannot write to a real database. Run: npx tsx scripts/cron-log.test.ts
process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://127.0.0.1:9';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-only-not-a-real-key';
import assert from 'node:assert/strict';

(async () => {
  const { NextRequest, NextResponse } = await import('next/server');
  const { withJobLog } = await import('../src/lib/cron-log');
  const errors: string[] = [];
  const realError = console.error;
  console.error = (...a: unknown[]) => { errors.push(a.map(String).join(' ')); };
  const req = (q = '') => new NextRequest(`http://localhost/api/cron/mls-sync${q}`);
  try {
    // A normal answer comes back untouched, body and status, and can still be read by the caller.
    let res = await withJobLog('mls-sync', async () => NextResponse.json({ synced: 3, failed: 0, total: 3 }))(req());
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { synced: 3, failed: 0, total: 3 });
    assert.ok(errors.some(e => e.includes('could not log mls-sync')), 'a log that cannot be written is reported, not hidden');

    // A wrong password answer passes through and nothing is logged.
    errors.length = 0;
    res = await withJobLog('mls-sync', async () => NextResponse.json({ error: 'Unauthorized' }, { status: 401 }))(req());
    assert.equal(res.status, 401);
    assert.equal(errors.length, 0, '401: no log attempt at all');

    // A dry run is not logged either.
    res = await withJobLog('mls-sync', async () => NextResponse.json({ synced: 9 }))(req('?dry=1'));
    assert.equal(res.status, 200);
    assert.equal(errors.length, 0, 'dry run: no log attempt at all');

    // A job that crashes becomes a clean 500 instead of an unhandled error.
    res = await withJobLog('mls-sync', async () => { throw new Error('SABOR 503'); })(req());
    assert.equal(res.status, 500);
    assert.deepEqual(await res.json(), { error: 'Internal error' });
    assert.ok(errors.some(e => e.includes('[cron/mls-sync] crashed')));

    // An answer that is not JSON passes through.
    res = await withJobLog('mls-sync', async () => new Response('plain text', { status: 200 }))(req());
    assert.equal(await res.text(), 'plain text');

    // An error answer keeps its status and body.
    res = await withJobLog('mls-sync', async () => NextResponse.json({ error: 'MLS sync failed.' }, { status: 500 }))(req());
    assert.equal(res.status, 500);
    assert.deepEqual(await res.json(), { error: 'MLS sync failed.' });
  } finally { console.error = realError; }
  console.log('cron-log: ok');
})().catch(e => { console.error(e); process.exit(1); });
