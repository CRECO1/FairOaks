/* The email draft guard's database file (supabase/email-draft-guard-2026-12.sql), run for real on a THROWAWAY Postgres
   that holds the CRM's structure and no real rows. It deletes every email draft in that database, so it refuses any host
   but this computer and any database that holds a login it did not make itself.

     DRAFT_TEST_DB=postgres://postgres:throwaway@127.0.0.1:55432/crm \
     PG_MODULE=/abs/path/to/node_modules/pg  npx tsx scripts/draft-guard-db.test.ts

   DRAFT_GUARD_SQL=/path/to/a/changed/copy.sql loads that copy instead: a deliberately broken copy must make this test FAIL.

   What it proves:
     · the file leaves every existing draft exactly as it was, and gives each its own version number
     · the version number changes on every kind of save (insert, update, upsert, a rename by the contact merge, a save that
       tries to set the number itself), always upward, and a number is never used twice, even after a delete
     · a save or a discard that names an old version changes nothing; of two saves at the same moment exactly one wins;
       of two "this version is being sent" claims exactly one wins
     · a browser (signed in or not) can do nothing with the drafts, the sent-versions table or the counter; the server can
     · running the file twice is safe; the written undo puts the structure back and loses no draft
     · the file's own checks stop it (and leave the database exactly as it was) when its result would be wrong: 18 cases
*/
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// The "pg" driver is not one of the CRM's own packages: point PG_MODULE at any copy on this computer.
const { Client } = createRequire(import.meta.url)(process.env.PG_MODULE || 'pg') as { Client: new (c: { connectionString: string }) => Pg };
interface Pg { connect(): Promise<void>; end(): Promise<void>; query(sql: string, params?: unknown[]): Promise<{ rows: Row[]; rowCount: number | null }> }
type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const url = process.env.DRAFT_TEST_DB || '';
const host = (() => { try { return new URL(url).hostname; } catch { return ''; } })();
if (!url || !['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host)) {
  console.log('SKIPPED: set DRAFT_TEST_DB to a throwaway Postgres on this computer (127.0.0.1). It is never run anywhere else.');
  process.exit(url ? 1 : 0);
}
const REAL_FILE = resolve(process.cwd(), 'supabase/email-draft-guard-2026-12.sql');
const SQL_FILE = process.env.DRAFT_GUARD_SQL || REAL_FILE;
const REAL = readFileSync(REAL_FILE, 'utf8');
const SQL = readFileSync(SQL_FILE, 'utf8');

let failed = 0, passed = 0;
function ok(cond: unknown, what: string) { if (cond) passed++; else { failed++; console.log('  ✗ ' + what); } }
function eq(a: unknown, b: unknown, what: string) { ok(JSON.stringify(a) === JSON.stringify(b), `${what}\n      got      ${JSON.stringify(a)}\n      expected ${JSON.stringify(b)}`); }

const db = new Client({ connectionString: url });
const db2 = new Client({ connectionString: url });
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

// The undo is taken from the file itself, so what is tested is what is written down.
const UNDO = (() => {
  const tail = REAL.slice(REAL.indexOf('To undo'));
  const lines = tail.split('\n').filter(l => /^--   \S/.test(l)).map(l => l.replace(/^--   /, '').replace(/\s+--.*$/, ''));
  if (lines.length < 6 || !/^begin;$/.test(lines[0])) throw new Error('could not read the undo block from the file');
  return lines.join('\n');
})();

/** Run a whole file. null = it committed; otherwise the error text, with the transaction rolled back. */
async function apply(sql: string): Promise<string | null> {
  try { await db.query(sql); return null; }
  catch (e) { await db.query('rollback').catch(() => {}); return (e as Error).message; }
}
const exists = async (what: 'table' | 'seq' | 'col' | 'fn') => {
  const sql = what === 'table' ? `select to_regclass('public.crm_email_draft_sent') is not null as x`
    : what === 'seq' ? `select to_regclass('public.crm_email_drafts_rev_seq') is not null as x`
    : what === 'col' ? `select exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'crm_email_drafts' and column_name = 'rev') as x`
    : `select exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname = 'crm_email_drafts_set_rev') as x`;
  return (await db.query(sql)).rows[0].x as boolean;
};
/** Everything about the structure this file may touch, as one string. */
async function structure(): Promise<string> {
  const cols = (await db.query(`select column_name || ':' || data_type as c from information_schema.columns where table_schema = 'public' and table_name = 'crm_email_drafts' order by ordinal_position`)).rows.map(r => r.c);
  const trig = (await db.query(`select tgname from pg_trigger where tgrelid = 'public.crm_email_drafts'::regclass and not tgisinternal order by 1`)).rows.map(r => r.tgname);
  const pol = (await db.query(`select count(*)::int as n from pg_policies where schemaname = 'public' and tablename in ('crm_email_drafts', 'crm_email_draft_sent')`)).rows[0].n;
  return JSON.stringify({ cols, trig, pol, table: await exists('table'), seq: await exists('seq'), fn: await exists('fn') });
}
const VALUES = 'user_id, draft_key, subject, to_emails, more_to, cc_emails, bcc_emails, body_html, context, updated_at';
const drafts = async () => JSON.stringify((await db.query(`select ${VALUES} from public.crm_email_drafts order by user_id, draft_key`)).rows);
const revs = async (): Promise<Record<string, number>> => Object.fromEntries((await db.query(`select draft_key, rev from public.crm_email_drafts order by draft_key`)).rows.map(r => [r.draft_key as string, Number(r.rev)]));
const revOf = async (user: string, key: string) => { const r = (await db.query(`select rev from public.crm_email_drafts where user_id = $1 and draft_key = $2`, [user, key])).rows[0]; return r ? Number(r.rev) : null; };

const U1 = randomUUID(), U2 = randomUUID();
/** Back to the starting point: no guard, two fake logins, three old-style drafts. */
async function seed() {
  await db.query('reset role');
  await db.query(UNDO);
  await db.query(`delete from public.crm_email_drafts`);
  await db.query(`delete from public.crm_profiles where email like '%@example.test'`);
  await db.query(`delete from auth.users where email like '%@example.test'`);
  for (const id of [U1, U2]) {
    await db.query(`insert into auth.users (id, email) values ($1, $2)`, [id, `zzt-${id}@example.test`]);
    await db.query(`insert into public.crm_profiles (id, email, first_name, last_name, role) values ($1, $2, 'ZZT', 'Agent', 'agent')`, [id, `zzt-${id}@example.test`]);
  }
  const ins = (u: string, key: string, subject: string, body: string, ctx: object, at: string) =>
    db.query(`insert into public.crm_email_drafts (user_id, draft_key, subject, to_emails, more_to, cc_emails, bcc_emails, body_html, context, updated_at) values ($1,$2,$3,$4,'',$5,'',$6,$7,$8)`,
      [u, key, subject, 'pat@example.test', key.startsWith('dock') ? 'cc@example.test' : '', body, JSON.stringify(ctx), at]);
  await ins(U1, 'dock:pat@example.test:Portal check-in', 'Portal check-in', '<p>Hi Pat,</p>' + '<p>A long paragraph. </p>'.repeat(400), { kind: 'dock', files: [{ kind: 'deal', id: 'f1', name: 'a.pdf', size: 10, type: 'application/pdf' }] }, '2026-11-24T23:55:01.123Z');
  await ins(U1, `contact:${randomUUID()}:new`, 'Tour times', '<p>Friday at 10?</p>', { kind: 'contact', label: 'Pat Example' }, '2026-12-01T15:00:00Z');
  await ins(U2, 'dock:pat@example.test:Portal check-in', 'Same name, another person', '<p>mine</p>', { kind: 'dock' }, '2026-12-02T15:00:00.5Z');
}
async function asRole<T>(role: string, fn: () => Promise<T>): Promise<T> { await db.query(`set role ${role}`); try { return await fn(); } finally { await db.query('reset role'); } }
const errCode = async (fn: () => Promise<unknown>): Promise<string> => { try { await fn(); return 'no error'; } catch (e) { return String((e as { code?: string }).code ?? (e as Error).message); } };

(async () => {
  await db.connect(); await db2.connect();
  const strangers = Number((await db.query(`select count(*)::int as n from public.crm_profiles where email not like '%@example.test'`)).rows[0].n);
  if (strangers) { console.log(`REFUSED: this database holds ${strangers} login(s) this test did not make. It only runs on a throwaway database.`); process.exit(1); }

  // The live database gives every new table, counter and function in "public" to the browser roles and the server by
  // default (a Supabase project is set up that way). The throwaway database is set up the same, so the file has to take
  // the browser's access away itself, exactly as it must on live.
  await db.query(`
    alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
    alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
    alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
    grant usage on schema public to anon, authenticated, service_role;
    grant all on public.crm_email_drafts, public.crm_profiles to service_role;
    revoke all on public.crm_email_drafts from anon, authenticated;`);

  // ═══ 1. The file itself: existing drafts untouched, each with its own number ═══
  await seed();
  const structure0 = await structure();
  const before = await drafts();
  ok(!(await exists('col')) && !(await exists('table')), 'start: no guard in place');
  const err = await apply(SQL);
  eq(err, null, 'the file runs and commits');
  if (err) { console.log(`\nFAILED: the file did not apply, so nothing else can be tested.`); process.exit(1); }
  eq(await drafts(), before, 'every existing draft value is identical after the file');
  const r0 = await revs();
  ok(Object.keys(r0).length === 2 && (await db.query(`select count(*)::int n, count(distinct rev)::int d from public.crm_email_drafts`)).rows.every(r => r.n === 3 && r.d === 3), 'three drafts, three different version numbers');
  ok(await exists('table') && await exists('seq') && await exists('fn'), 'the sent-versions table, the counter and the function exist');
  eq((await db.query(`select count(*)::int as n from public.crm_email_draft_sent`)).rows[0].n, 0, 'the sent-versions table starts empty');

  // ═══ 2. The number goes up on every kind of save, and is never used twice ═══
  const seen: number[] = (await db.query(`select rev from public.crm_email_drafts order by rev`)).rows.map(r => Number(r.rev));
  const KEY = 'dock:pat@example.test:Portal check-in';
  const step = async (what: string, run: () => Promise<unknown>, user = U1, key = KEY) => {
    const prev = Math.max(...seen);
    await run();
    const now = await revOf(user, key);
    ok(now !== null && now > prev && !seen.includes(now), `${what}: the version went up to a number never used before (was at most ${prev}, now ${now})`);
    if (now !== null) seen.push(now);
  };
  await step('a plain update', () => db.query(`update public.crm_email_drafts set subject = 'edited' where user_id = $1 and draft_key = $2`, [U1, KEY]));
  await step('an update that changes nothing', () => db.query(`update public.crm_email_drafts set subject = subject where user_id = $1 and draft_key = $2`, [U1, KEY]));
  await step('an update that tries to set the number itself', () => db.query(`update public.crm_email_drafts set rev = 1, body_html = '<p>x</p>' where user_id = $1 and draft_key = $2`, [U1, KEY]));
  await step('an update that tries to keep the old number', () => db.query(`update public.crm_email_drafts set rev = rev, body_html = '<p>y</p>' where user_id = $1 and draft_key = $2`, [U1, KEY]));
  await step('an upsert over an existing draft (how the screens save today)', () => db.query(
    `insert into public.crm_email_drafts (user_id, draft_key, subject, body_html) values ($1, $2, 'upserted', '<p>z</p>')
       on conflict (user_id, draft_key) do update set subject = excluded.subject, body_html = excluded.body_html, updated_at = now()`, [U1, KEY]));
  await step('a brand-new draft', () => db.query(`insert into public.crm_email_drafts (user_id, draft_key, subject) values ($1, 'dock:new', 'new')`, [U1]), U1, 'dock:new');
  await step('a new draft that tries to set the number itself', () => db.query(`insert into public.crm_email_drafts (user_id, draft_key, subject, rev) values ($1, 'dock:forced', 'forced', -5)`, [U1]), U1, 'dock:forced');
  await step('a rename, the way the contact merge moves a draft', () => db.query(`update public.crm_email_drafts set draft_key = 'dock:renamed', context = '{"kind":"dock"}' where user_id = $1 and draft_key = 'dock:new'`, [U1]), U1, 'dock:renamed');
  // delete the newest, then write again: the old number must not come back
  await db.query(`delete from public.crm_email_drafts where user_id = $1 and draft_key = 'dock:renamed'`, [U1]);
  await step('a draft written after the newest one was deleted', () => db.query(`insert into public.crm_email_drafts (user_id, draft_key, subject) values ($1, 'dock:renamed', 'again')`, [U1]), U1, 'dock:renamed');
  await step('another person\'s draft with the same name', () => db.query(`update public.crm_email_drafts set subject = 'theirs, edited' where user_id = $1 and draft_key = $2`, [U2, KEY]), U2, KEY);
  ok(new Set(seen).size === seen.length && seen.every((n, i) => i === 0 || n > seen[i - 1]), 'all version numbers seen are different and in rising order');

  // ═══ 3. A save or a discard that names an old version changes nothing ═══
  {
    const cur = (await revOf(U1, KEY))!, stale = cur - 1;
    const snap = await drafts();
    const u = await db.query(`update public.crm_email_drafts set body_html = '<p>from a stale window</p>' where user_id = $1 and draft_key = $2 and rev = $3`, [U1, KEY, stale]);
    eq(u.rowCount, 0, 'a save from an old version matches nothing');
    const d = await db.query(`delete from public.crm_email_drafts where user_id = $1 and draft_key = $2 and rev = $3`, [U1, KEY, stale]);
    eq(d.rowCount, 0, 'a discard from an old version matches nothing');
    eq(await drafts(), snap, 'and the drafts are exactly as they were');
    eq(await revOf(U1, KEY), cur, 'and the version did not move');
    const good = await db.query(`update public.crm_email_drafts set body_html = '<p>from the current window</p>' where user_id = $1 and draft_key = $2 and rev = $3 returning rev`, [U1, KEY, cur]);
    ok(good.rowCount === 1 && Number(good.rows[0].rev) > cur, 'a save from the current version goes through and hands back the new number');
  }

  // ═══ 4. Two saves at the same moment: exactly one wins ═══
  {
    const base = (await revOf(U1, KEY))!;
    await db.query('begin');
    const first = await db.query(`update public.crm_email_drafts set subject = 'window 1' where user_id = $1 and draft_key = $2 and rev = $3`, [U1, KEY, base]);
    const second = db2.query(`update public.crm_email_drafts set subject = 'window 2' where user_id = $1 and draft_key = $2 and rev = $3`, [U1, KEY, base]);
    await sleep(300);
    await db.query('commit');
    const late = await second;
    eq([first.rowCount, late.rowCount], [1, 0], 'of two saves from the same version, the first wins and the second matches nothing');
    eq((await db.query(`select subject from public.crm_email_drafts where user_id = $1 and draft_key = $2`, [U1, KEY])).rows[0].subject, 'window 1', 'the draft holds the first window\'s text');
  }

  // ═══ 5. The sent-versions table ═══
  {
    const rev = (await revOf(U1, KEY))!;
    // two "I am sending this version" claims at once: exactly one wins
    await db.query('begin');
    await db.query(`insert into public.crm_email_draft_sent (user_id, draft_key, rev, how) values ($1, $2, $3, 'sending')`, [U1, KEY, rev]);
    const second = errCode(() => db2.query(`insert into public.crm_email_draft_sent (user_id, draft_key, rev, how) values ($1, $2, $3, 'sending')`, [U1, KEY, rev]));
    await sleep(300);
    await db.query('commit');
    eq(await second, '23505', 'of two claims on the same version, the second is refused');
    const fin = await db.query(`update public.crm_email_draft_sent set how = 'sent', sent_at = now() where user_id = $1 and draft_key = $2 and rev = $3 and how = 'sending'`, [U1, KEY, rev]);
    eq(fin.rowCount, 1, 'a claim can be marked sent');
    eq(await errCode(() => db.query(`insert into public.crm_email_draft_sent (user_id, draft_key, rev, how) values ($1, $2, $3, 'scheduled')`, [U1, KEY, rev + 1000])), 'no error', '"scheduled" is accepted, and a later version of the same draft can be marked too');
    eq(await errCode(() => db.query(`insert into public.crm_email_draft_sent (user_id, draft_key, rev, how) values ($1, 'k', 1, 'whatever')`, [U1])), '23514', 'any other "how" is refused');
    eq(await errCode(() => db.query(`insert into public.crm_email_draft_sent (user_id, draft_key, rev) values ($1, 'k', 1)`, [randomUUID()])), '23503', 'a mark for a login that does not exist is refused');
    eq(await errCode(() => db.query(`insert into public.crm_email_draft_sent (user_id, draft_key, rev, how) values ($1, $2, $3, 'sent')`, [U2, KEY, rev])), 'no error', 'another person can hold the same draft name and number');
  }

  // ═══ 6. Who can do what ═══
  for (const role of ['anon', 'authenticated']) {
    eq(await asRole(role, () => errCode(() => db.query(`select 1 from public.crm_email_draft_sent limit 1`))), '42501', `${role} cannot read the sent-versions table`);
    eq(await asRole(role, () => errCode(() => db.query(`insert into public.crm_email_draft_sent (user_id, draft_key, rev) values ($1, 'x', 1)`, [U1]))), '42501', `${role} cannot write the sent-versions table`);
    eq(await asRole(role, () => errCode(() => db.query(`delete from public.crm_email_draft_sent`))), '42501', `${role} cannot delete from the sent-versions table`);
    eq(await asRole(role, () => errCode(() => db.query(`select nextval('public.crm_email_drafts_rev_seq')`))), '42501', `${role} cannot use the counter`);
    eq(await asRole(role, () => errCode(() => db.query(`select 1 from public.crm_email_drafts limit 1`))), '42501', `${role} still cannot read drafts`);
  }
  {
    const made = await asRole('service_role', async () => {
      const a = await db.query(`insert into public.crm_email_drafts (user_id, draft_key, subject) values ($1, 'dock:server', 'by the server') returning rev`, [U1]);
      const b = await db.query(`update public.crm_email_drafts set subject = 'by the server, again' where user_id = $1 and draft_key = 'dock:server' and rev = $2 returning rev`, [U1, a.rows[0].rev]);
      await db.query(`insert into public.crm_email_draft_sent (user_id, draft_key, rev, how) values ($1, 'dock:server', $2, 'sending')`, [U1, b.rows[0].rev]);
      const c = await db.query(`delete from public.crm_email_draft_sent where user_id = $1 and draft_key = 'dock:server' returning rev`, [U1]);
      const d = await db.query(`delete from public.crm_email_drafts where user_id = $1 and draft_key = 'dock:server' and rev = $2`, [U1, b.rows[0].rev]);
      return [Number(b.rows[0].rev) > Number(a.rows[0].rev), c.rowCount, d.rowCount];
    });
    eq(made, [true, 1, 1], 'the server can save a draft (the number goes up), claim it, release it and discard it');
  }

  // ═══ 7. Running the file a second time is safe ═══
  {
    const snap = await drafts(), revSnap = JSON.stringify(await revs());
    const marks = (await db.query(`select count(*)::int as n from public.crm_email_draft_sent`)).rows[0].n;
    ok(marks >= 3, 'there are marks in the sent-versions table before the second run');
    eq(await apply(SQL), null, 'the file runs a second time');
    eq(await drafts(), snap, 'second run: every draft value identical');
    eq(JSON.stringify(await revs()), revSnap, 'second run: every version number unchanged');
    eq((await db.query(`select count(*)::int as n from public.crm_email_draft_sent`)).rows[0].n, marks, 'second run: the sent-versions rows are all still there');
    const cur = (await revOf(U1, KEY))!;
    await db.query(`update public.crm_email_drafts set subject = 'after the second run' where user_id = $1 and draft_key = $2`, [U1, KEY]);
    ok((await revOf(U1, KEY))! > cur, 'second run: the number still goes up on a save');
  }

  // ═══ 8. Removing a login removes its drafts and its marks, and nobody else's ═══
  {
    const others = (await db.query(`select count(*)::int as n from public.crm_email_draft_sent where user_id = $1`, [U2])).rows[0].n;
    await db.query(`delete from auth.users where id = $1`, [U1]);
    eq((await db.query(`select (select count(*) from public.crm_email_drafts where user_id = $1)::int as d, (select count(*) from public.crm_email_draft_sent where user_id = $1)::int as m`, [U1])).rows[0], { d: 0, m: 0 }, 'the removed login\'s drafts and marks are gone');
    eq((await db.query(`select (select count(*) from public.crm_email_drafts where user_id = $1)::int as d, (select count(*) from public.crm_email_draft_sent where user_id = $1)::int as m`, [U2])).rows[0], { d: 1, m: others }, 'the other login keeps its draft and its marks');
  }

  // ═══ 9. The written undo: structure back to the start, no draft lost ═══
  {
    await seed();
    await apply(SQL);
    await db.query(`update public.crm_email_drafts set subject = 'edited while the guard was on' where user_id = $1 and draft_key = $2`, [U1, KEY]);
    const snap = await drafts();
    await db.query(UNDO);
    eq(await structure(), structure0, 'after the undo the structure is what it was before the file');
    eq(await drafts(), snap, 'after the undo every draft is still there, with its latest text');
    eq(await errCode(() => db.query(
      `insert into public.crm_email_drafts (user_id, draft_key, subject) values ($1, $2, 'saved by the old code')
         on conflict (user_id, draft_key) do update set subject = excluded.subject, updated_at = now()`, [U1, KEY])), 'no error', 'after the undo the old way of saving works');
  }

  // ═══ 10. The file's own checks: each wrong result is stopped, and the database is left exactly as it was ═══
  if (SQL_FILE === REAL_FILE) {
    const change = (from: string, to: string) => { if (!REAL.includes(from)) throw new Error('the text to change is not in the file: ' + from.slice(0, 60)); return REAL.replace(from, to); };
    const CHECKS = '-- ── 3. Checks.';
    const beforeChecks = (extra: string) => change(CHECKS, `${extra}\n${CHECKS}`);
    const cases: Array<[string, string, RegExp]> = [
      ['the browser keeps access to the new table', change('revoke all on public.crm_email_draft_sent from public, anon, authenticated;', ''), /browser role holds a privilege/],
      ['the browser keeps access to the counter', change('revoke all on sequence public.crm_email_drafts_rev_seq from public, anon, authenticated;', ''), /browser role can use the counter/],
      ['the trigger fires on new drafts only', change('before insert or update on public.crm_email_drafts', 'before insert on public.crm_email_drafts'), /version trigger is missing or not set up/],
      ['the trigger fires only when the body changes', change('before insert or update on public.crm_email_drafts', 'before insert or update of body_html on public.crm_email_drafts'), /version trigger is missing or not set up/],
      ['the trigger has an "only when" condition', change('for each row execute function public.crm_email_drafts_set_rev();', `for each row when (new.subject <> '') execute function public.crm_email_drafts_set_rev();`), /version trigger is missing or not set up/],
      ['the trigger is switched off', beforeChecks('alter table public.crm_email_drafts disable trigger crm_email_drafts_rev;'), /version trigger is missing or not set up/],
      ['a second trigger sits on the drafts table', beforeChecks(`create function public.zzt_other() returns trigger language plpgsql as $z$ begin return new; end $z$;\ncreate trigger zzt_other before update on public.crm_email_drafts for each row execute function public.zzt_other();`), /has another trigger/],
      ['an existing draft\'s text is changed', beforeChecks(`update public.crm_email_drafts set subject = subject || ' ';`), /existing draft value changed/],
      ['an existing draft\'s saved time is changed', beforeChecks(`update public.crm_email_drafts set updated_at = now();`), /existing draft value changed/],
      ['a draft is removed', beforeChecks(`delete from public.crm_email_drafts where draft_key = (select min(draft_key) from public.crm_email_drafts);`), /number of drafts changed/],
      ['two drafts share a number', beforeChecks(`alter table public.crm_email_drafts disable trigger crm_email_drafts_rev;\nupdate public.crm_email_drafts set rev = 1;\nalter table public.crm_email_drafts enable trigger crm_email_drafts_rev;`), /share a version number/],
      ['the counter is set back', beforeChecks(`select setval('public.crm_email_drafts_rev_seq', 1, false);`), /counter is behind/],
      ['the counter is not tied to the column', change('alter sequence public.crm_email_drafts_rev_seq owned by public.crm_email_drafts.rev;', ''), /not tied to the rev column/],
      ['the server cannot use the counter', beforeChecks('revoke all on sequence public.crm_email_drafts_rev_seq from service_role;'), /server cannot use the counter/],
      ['the server cannot use the new table', beforeChecks('revoke all on public.crm_email_draft_sent from service_role;'), /server cannot use the sent-versions table/],
      ['the server loses the drafts table', beforeChecks('revoke update on public.crm_email_drafts from service_role;'), /server lost access to the drafts table/],
      ['row level security is left off', change('alter table public.crm_email_draft_sent enable row level security;', ''), /row level security is off/],
      ['the new table gets a policy', beforeChecks(`create policy zzt_open on public.crm_email_draft_sent for select using (true);`), /has a policy/],
      ['the new table has an extra column', beforeChecks('alter table public.crm_email_draft_sent add column note text;'), /expected columns/],
      ['the new table allows only one mark per draft', change('primary key (user_id, draft_key, rev)', 'primary key (user_id, draft_key)'), /expected key/],
    ];
    for (const [what, sql, expected] of cases) {
      await seed();
      const s0 = await structure(), d0 = await drafts();
      const e = await apply(sql);
      ok(e !== null && expected.test(e), `stopped when ${what}${e === null ? ' (it COMMITTED)' : expected.test(e) ? '' : ` (wrong reason: ${e})`}`);
      eq(await structure(), s0, `…and the structure is untouched (${what})`);
      eq(await drafts(), d0, `…and the drafts are untouched (${what})`);
      if (await exists('fn')) { failed++; console.log(`  ✗ a function was left behind (${what})`); }
      await db.query(`drop function if exists public.zzt_other() cascade`);
    }
    // the control: after all that, the real file still applies cleanly
    await seed();
    eq(await apply(REAL), null, 'the real file applies after the 20 stopped attempts');
  } else {
    console.log('  (a changed copy is loaded: the file\'s own stop-checks are tested with the real file only)');
  }

  await db.end(); await db2.end();
  console.log(failed ? `\ndraft-guard-db: ${failed} FAILED, ${passed} passed` : `draft-guard-db: ok (${passed} checks)`);
  process.exit(failed ? 1 : 0);
})().catch(async e => { console.error('draft-guard-db crashed:', e); process.exit(1); });
