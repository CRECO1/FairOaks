/* The contact merge (supabase/contact-merge-2026-12.sql), run for real on a THROWAWAY Postgres that holds the CRM's
   structure and no real rows. It EMPTIES EVERY TABLE before each case, so it refuses any host but this computer and any
   database that holds a contact it did not make itself.

     MERGE_TEST_DB=postgres://postgres:throwaway@127.0.0.1:55432/crm \
     PG_MODULE=/abs/path/to/node_modules/pg  npx tsx scripts/merge-contacts-db.test.ts

   MERGE_SQL=/path/to/a/changed/copy.sql loads that copy instead: a deliberately broken copy must make this test FAIL.

   What it proves, with a fake pair of cards that has records in every place a contact's id is kept, plus a clash on
   every unique rule:
     · nothing anywhere still mentions the duplicate afterwards (every row of every table is searched, not just the
       places the merge knows about), except the merge record and the delete log
     · no row is lost: every table's row count is exactly what the rules say it should be
     · rows that have nothing to do with the two cards are untouched, byte for byte
     · clashing rows are combined and kept in full in the merge record
     · an unsubscribe is carried; a bounced duplicate does not stop, or dead-list, a working address
     · the preview (dry run) and every refusal leave the database exactly as it was
*/
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { CONTACT_LINKS, planMerge, type Card } from '../src/lib/merge-contacts-rules';

// The "pg" driver is not one of the CRM's own packages: point PG_MODULE at any copy on this computer.
const { Client } = createRequire(import.meta.url)(process.env.PG_MODULE || 'pg') as { Client: new (c: { connectionString: string }) => Pg };
interface Pg { connect(): Promise<void>; end(): Promise<void>; query(sql: string, params?: unknown[]): Promise<{ rows: Row[]; rowCount: number | null }> }
type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const url = process.env.MERGE_TEST_DB || '';
const host = (() => { try { return new URL(url).hostname; } catch { return ''; } })();
if (!url || !['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host)) {
  console.log('SKIPPED: set MERGE_TEST_DB to a throwaway Postgres on this computer (127.0.0.1). It is never run anywhere else.');
  process.exit(url ? 1 : 0);
}
const SQL_FILE = process.env.MERGE_SQL || resolve(process.cwd(), 'supabase/contact-merge-2026-12.sql');

let failed = 0, passed = 0;
const fails: string[] = [];
function ok(cond: unknown, what: string) { if (cond) passed++; else { failed++; fails.push(what); console.log('  ✗ ' + what); } }
function eq(a: unknown, b: unknown, what: string) { ok(JSON.stringify(a) === JSON.stringify(b), `${what}\n      got      ${JSON.stringify(a)}\n      expected ${JSON.stringify(b)}`); }

const db = new Client({ connectionString: url });
const q = (s: string) => '"' + s.replace(/"/g, '""') + '"';
const one = async (sql: string, p?: unknown[]) => (await db.query(sql, p)).rows[0];
const num = async (sql: string, p?: unknown[]) => Number(Object.values((await db.query(sql, p)).rows[0])[0]);

// ── structure, read once ──
interface Col { name: string; type: string; notnull: boolean; hasDefault: boolean }
const colCache = new Map<string, Col[]>();
async function columns(table: string): Promise<Col[]> {
  if (!colCache.has(table)) {
    const { rows } = await db.query(
      `select a.attname as name, format_type(a.atttypid, a.atttypmod) as type, a.attnotnull as notnull, (a.atthasdef or a.attidentity <> '') as "hasDefault"
         from pg_attribute a where a.attrelid = ('public.' || quote_ident($1))::regclass and a.attnum > 0 and not a.attisdropped order by a.attnum`, [table]);
    colCache.set(table, rows as Col[]);
  }
  return colCache.get(table)!;
}
let TABLES: string[] = [];
async function allTables() {
  const { rows } = await db.query(`select table_name from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE' order by 1`);
  return rows.map(r => r.table_name as string);
}
/** Unique rules on `table` that include `col`: the other columns of each. */
async function uniquesWith(table: string, col: string): Promise<string[][]> {
  const { rows } = await db.query(
    `select array(select a.attname::text from unnest(ix.indkey) with ordinality k(n, o) join pg_attribute a on a.attrelid = ix.indrelid and a.attnum = k.n order by k.o) as cols
       from pg_index ix where ix.indrelid = ('public.' || quote_ident($1))::regclass and ix.indisunique`, [table]);
  return rows.map(r => r.cols as string[]).filter(c => c.includes(col)).map(c => c.filter(x => x !== col));
}

// Values a check constraint insists on.
const FIXED: Record<string, unknown> = {
  'crm_campaign_sends.type': 'email', 'crm_campaign_sends.status': 'sent', 'crm_action_plan_sends.type': 'email',
  'crm_client_activities.type': 'call', 'crm_deal_emails.direction': 'sent', 'crm_deals.type': 'Tenant Lease',
  'crm_tag_review_skips.source': 'contact', 'email_tracking_events.event_type': 'open', 'crm_contact_review.kind': 'skip',
  'crm_campaigns.type': 'email', 'crm_campaigns.frequency': 'one-time',
};
let levelTurn = 0;
function filler(table: string, c: Col): unknown {
  const key = `${table}.${c.name}`;
  if (key in FIXED) return FIXED[key];
  if (key === 'crm_lead_sla_alerts.level') return (levelTurn++ % 2) + 1;     // only 1 and 2 exist
  if (c.type.endsWith('[]')) return [];
  if (c.type === 'uuid') return randomUUID();
  if (/^(text|character)/.test(c.type)) return 'zz-' + randomUUID();
  if (/^(smallint|integer|bigint|numeric|real|double)/.test(c.type)) return 1;
  if (c.type === 'boolean') return false;
  if (/^timestamp/.test(c.type)) return new Date().toISOString();
  if (c.type === 'date') return '2026-01-01';
  if (/^json/.test(c.type)) return {};
  throw new Error(`no filler for ${key} (${c.type})`);
}
/** Insert one row; required columns the caller left out are filled in. `also` lists extra columns to fill (non-null). */
async function ins(table: string, row: Row, also: string[] = []): Promise<Row> {
  const info = await columns(table);
  const full: Row = { ...row };
  for (const c of info) if (!(c.name in full) && ((c.notnull && !c.hasDefault) || also.includes(c.name))) full[c.name] = filler(table, c);
  const keys = Object.keys(full);
  const type = (k: string) => info.find(c => c.name === k)?.type ?? (() => { throw new Error(`${table} has no column ${k}`); })();
  const vals = keys.map(k => (/^json/.test(type(k)) && full[k] !== null ? JSON.stringify(full[k]) : full[k]));
  const { rows } = await db.query(`insert into public.${q(table)} (${keys.map(q).join(', ')}) values (${keys.map((k, i) => `$${i + 1}::${type(k)}`).join(', ')}) returning *`, vals);
  return rows[0];
}
/** Seed rows without their parents (a send without its campaign): foreign keys are not checked while this is on. */
const seeding = (on: boolean) => db.query(`set session_replication_role = ${on ? 'replica' : 'origin'}`);

async function snapshot(): Promise<Map<string, string[]>> {
  const m = new Map<string, string[]>();
  for (const t of TABLES) m.set(t, (await db.query(`select t::text as r from public.${q(t)} t`)).rows.map(r => r.r as string).sort());
  return m;
}
function sameSnapshot(a: Map<string, string[]>, b: Map<string, string[]>): string | null {
  for (const t of TABLES) if (JSON.stringify(a.get(t)) !== JSON.stringify(b.get(t))) return t;
  return null;
}
async function wipe() {
  const real = await num(`select count(*) from public.crm_clients where first_name not like 'ZZT%'`);
  if (real > 0) throw new Error(`REFUSING: this database holds ${real} contact(s) this test did not make. It only ever runs on an empty throwaway copy.`);
  await db.query(`truncate ${TABLES.map(t => 'public.' + q(t)).join(', ')} cascade`);
}
const merge = (keeper: string, dup: string, by: string | null, patch: Row = {}, expect: Row | null = null, dry = false) =>
  one(`select public.crm_merge_contacts($1::uuid, $2::uuid, $3::uuid, $4::jsonb, $5::jsonb, $6::boolean) as r`,
    [keeper, dup, by, JSON.stringify(patch), expect ? JSON.stringify(expect) : null, dry]).then(r => r.r as Row);
async function refuses(code: string, what: string, run: () => Promise<unknown>, before?: Map<string, string[]>) {
  const snap = before ?? await snapshot();
  let msg = '';
  try { await run(); } catch (e) { msg = (e as Error).message; }
  ok(msg.startsWith(code), `${what}: refuses with ${code} (got "${msg.slice(0, 110) || 'no error: it went through'}")`);
  const changed = sameSnapshot(snap, await snapshot());
  ok(!changed, `${what}: nothing changed (table ${changed} did)`);
}

const RULES = CONTACT_LINKS;
// Two card owners (an owner must be a real login).
const AGENT_A = randomUUID(), AGENT_B = randomUUID();
const linkRules = RULES.filter(r => r.how === 'move' || r.how === 'fold');
const arrayRules = RULES.filter(r => r.how === 'array');
const jsonRules = RULES.filter(r => r.how === 'json');

interface Seeded {
  K: string; D: string; B: string; X: string; by: string;
  dRows: Map<string, string[]>;            // "table.col" → ids of the duplicate's rows (tables with an id)
  arrays: Map<string, { id: string; before: string[] }[]>;
  drafts: { u1: string; u2: string; u3: string };
  enroll: { dClash: Row; kClash: Row; dPlan: Row; kPlan: Row; dSends: string[]; dPlanSends: string[] };
  earlierMerge: string; cacheKeep: string;
}

/** Two cards, a bystander and a fourth card, with records on every link and a clash on every unique rule. */
async function seed(keeper: Row, dup: Row): Promise<Seeded> {
  await wipe();
  levelTurn = 0;
  const [K, D, B, X, by] = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  await seeding(true);
  for (const id of [AGENT_A, AGENT_B, by]) await ins('crm_profiles', { id, email: `zzt-${id}@example.test`, first_name: 'ZZT', last_name: 'Agent', role: id === by ? 'super_admin' : 'agent' });
  await seeding(false);
  await ins('crm_clients', { id: K, business_unit: 'commercial', first_name: 'ZZT', last_name: 'Keeper', ...keeper });
  await ins('crm_clients', { id: D, business_unit: 'commercial', first_name: 'ZZT', last_name: 'Duplicate', ...dup });
  await ins('crm_clients', { id: B, business_unit: 'commercial', first_name: 'ZZT', last_name: 'Bystander', email: `zzt-bystander-${B}@example.test` });
  await ins('crm_clients', { id: X, business_unit: 'commercial', first_name: 'ZZT', last_name: 'Fourth' });
  await seeding(true);

  const dRows = new Map<string, string[]>();
  for (const r of linkRules) {
    const others = [...new Set((await uniquesWith(r.t, r.c)).flat())];
    const d1 = await ins(r.t, { [r.c]: D }, others);
    const d2 = await ins(r.t, { [r.c]: D }, others);
    await ins(r.t, { [r.c]: B }, others);
    // A clash on every unique rule that includes the contact: the keeper already has "the same thing" as d1.
    for (const ux of await uniquesWith(r.t, r.c)) {
      await ins(r.t, { [r.c]: K, ...Object.fromEntries(ux.map(c => [c, d1[c]])) }, others);
    }
    // And a row of the keeper's own that clashes with nothing.
    await ins(r.t, { [r.c]: K }, others).catch(() => undefined);
    dRows.set(`${r.t}.${r.c}`, [d1.id, d2.id].filter(Boolean));
  }

  // Campaign and action-plan history hangs off the enrollment: put the duplicate's sends on its CLASHING enrollment,
  // the one that is folded away. They must end up on the keeper's enrollment, not disappear with the row.
  const dClash = await one(`select d.* from public.crm_campaign_enrollments d join public.crm_campaign_enrollments k on k.campaign_id = d.campaign_id and k.client_id = $1 where d.client_id = $2`, [K, D]);
  const kClash = await one(`select * from public.crm_campaign_enrollments where campaign_id = $1 and client_id = $2`, [dClash.campaign_id, K]);
  // (A row changed twice in one transaction has ALL its links re-checked, so these two need their real parents.)
  await ins('crm_campaigns', { id: dClash.campaign_id });
  await db.query(`update public.crm_campaign_sends set enrollment_id = $1, campaign_id = $2 where client_id = $3`, [dClash.id, dClash.campaign_id, D]);
  await db.query(`update public.crm_campaign_enrollments set active = true, next_send_at = '2027-03-01T00:00:00Z', enrolled_at = '2026-01-01T00:00:00Z', merge_fields = '{"a":"dup","b":"dup"}' where id = $1`, [dClash.id]);
  await db.query(`update public.crm_campaign_enrollments set active = false, next_send_at = '2027-02-01T00:00:00Z', enrolled_at = '2026-06-01T00:00:00Z', merge_fields = '{"a":"keeper"}' where id = $1`, [kClash.id]);
  const dPlan = await one(`select d.* from public.crm_action_plan_enrollments d join public.crm_action_plan_enrollments k on k.plan_id = d.plan_id and k.client_id = $1 where d.client_id = $2`, [K, D]);
  const kPlan = await one(`select * from public.crm_action_plan_enrollments where plan_id = $1 and client_id = $2`, [dPlan.plan_id, K]);
  await ins('crm_action_plans', { id: dPlan.plan_id });
  await db.query(`update public.crm_action_plan_sends set enrollment_id = $1, plan_id = $2 where client_id = $3`, [dPlan.id, dPlan.plan_id, D]);
  await db.query(`update public.crm_action_plan_enrollments set current_step = 3, next_step_at = '2027-05-05T00:00:00Z', started_at = '2026-02-02T00:00:00Z', active = true where id = $1`, [dPlan.id]);
  await db.query(`update public.crm_action_plan_enrollments set current_step = 1, next_step_at = '2027-01-01T00:00:00Z', started_at = '2026-03-03T00:00:00Z', active = true where id = $1`, [kPlan.id]);
  const dSends = (await db.query(`select id from public.crm_campaign_sends where client_id = $1`, [D])).rows.map(r => r.id as string);
  const dPlanSends = (await db.query(`select id from public.crm_action_plan_sends where client_id = $1`, [D])).rows.map(r => r.id as string);
  // The sheet-note clash: two different texts, which must both survive.
  await db.query(`update public.crm_client_activities set note = 'note typed on the duplicate' where client_id = $1 and sheet_doc_id in (select sheet_doc_id from public.crm_client_activities where client_id = $2)`, [D, K]);
  await db.query(`update public.crm_client_activities set note = 'note typed on the keeper' where client_id = $1 and sheet_doc_id in (select sheet_doc_id from public.crm_client_activities where client_id = $2)`, [K, D]);

  // Lists of ids.
  const arrays = new Map<string, { id: string; before: string[] }[]>();
  for (const r of arrayRules) {
    const rows: { id: string; before: string[] }[] = [];
    for (const before of [[D], [D, K], [X, D, B], [K], [B]]) {
      const extra = r.t === 'crm_clients' ? { first_name: 'ZZT', last_name: 'Tagger', business_unit: 'commercial' } : {};
      const row = await ins(r.t, { [r.c]: before, ...extra });
      rows.push({ id: row.id, before });
    }
    arrays.set(`${r.t}.${r.c}`, rows);
  }
  // A deal whose main contact is the duplicate and which lists the keeper as an added contact, and the other way round.
  const dealA = await ins('crm_deals', { client_id: D, additional_contact_ids: [K, X] });
  const dealB = await ins('crm_deals', { client_id: K, additional_contact_ids: [D] });
  arrays.get('crm_deals.additional_contact_ids')!.push({ id: dealA.id, before: ['own-deal-A'] }, { id: dealB.id, before: ['own-deal-B'] });

  // The id inside a json column.
  for (const r of jsonRules) {
    for (const who of [D, D, K, B]) await ins(r.t, { [r.c]: { [r.k!]: who, kept: 'this stays' } });
  }
  // Unsent drafts: one that simply moves, one where the keeper's is newer (the duplicate's is recorded and dropped),
  // one where the duplicate's is newer (the keeper's is recorded, the duplicate's takes its place).
  const drafts = { u1: randomUUID(), u2: randomUUID(), u3: randomUUID() };
  await ins('crm_email_drafts', { user_id: drafts.u1, draft_key: `contact:${D}:new`, subject: 'u1 dup', context: { id: D, kind: 'contact' } });
  await ins('crm_email_drafts', { user_id: drafts.u1, draft_key: `contact:${B}:new`, subject: 'u1 bystander', context: { id: B } });
  await ins('crm_email_drafts', { user_id: drafts.u2, draft_key: `contact:${D}:new`, subject: 'u2 dup (older)', context: { id: D }, updated_at: '2026-11-01T00:00:00Z' });
  await ins('crm_email_drafts', { user_id: drafts.u2, draft_key: `contact:${K}:new`, subject: 'u2 keeper (newer)', context: { id: K }, updated_at: '2026-12-01T00:00:00Z' });
  await ins('crm_email_drafts', { user_id: drafts.u3, draft_key: `contact:${D}:new`, subject: 'u3 dup (newer)', context: { id: D }, updated_at: '2026-12-01T00:00:00Z' });
  await ins('crm_email_drafts', { user_id: drafts.u3, draft_key: `contact:${K}:new`, subject: 'u3 keeper (older)', context: { id: K }, updated_at: '2026-11-01T00:00:00Z' });
  // A cache that mentions the duplicate, and one that does not.
  await ins('crm_engagement_cache', { key: 'zz-mentions-dup', payload: { rows: [{ client_id: D, opens: 3 }] } });
  const cacheKeep = (await ins('crm_engagement_cache', { key: 'zz-other', payload: { rows: [{ client_id: B, opens: 1 }] } })).key;
  // This file's own tables.
  const pair = (a: string, b: string) => ({ kind: 'not_duplicates', client_a: a < b ? a : b, client_b: a < b ? b : a, business_unit: 'commercial' });
  await ins('crm_contact_review', pair(D, X));   // must become keeper + X
  await ins('crm_contact_review', pair(D, K));   // the pair being merged: goes
  await ins('crm_contact_review', pair(D, B));   // keeper + B already exists: one stays
  await ins('crm_contact_review', pair(K, B));
  await ins('crm_contact_review', { kind: 'skip', client_a: D, business_unit: 'commercial' });
  await ins('crm_contact_review', { kind: 'skip', client_a: K, business_unit: 'commercial' });
  const earlierMerge = (await ins('crm_contact_merges', { keeper: D, dup: randomUUID(), dup_before: {}, keeper_before: {} })).id;
  await seeding(false);
  return { K, D, B, X, by, dRows, arrays, drafts, enroll: { dClash, kClash, dPlan, kPlan, dSends, dPlanSends }, earlierMerge, cacheKeep };
}

/** How many of the duplicate's rows clash with one of the keeper's, by the database's own unique rules. */
async function expectedFolds(s: Seeded): Promise<Map<string, number>> {
  const m = new Map<string, number>();
  for (const r of linkRules) {
    let n = 0;
    for (const ux of await uniquesWith(r.t, r.c)) {
      n += await num(`select count(*) from public.${q(r.t)} d join public.${q(r.t)} k on k.${q(r.c)} = $1 ${ux.map(c => `and k.${q(c)} = d.${q(c)}`).join(' ')} where d.${q(r.c)} = $2`, [s.K, s.D]);
    }
    if (n) m.set(`${r.t}.${r.c}`, n);
  }
  return m;
}
const countFor = (r: { t: string; c: string }, id: string) => num(`select count(*) from public.${q(r.t)} where ${q(r.c)} = $1`, [id]);
async function counts(s: Seeded) {
  const out = new Map<string, { K: number; D: number; B: number }>();
  for (const r of linkRules) out.set(`${r.t}.${r.c}`, { K: await countFor(r, s.K), D: await countFor(r, s.D), B: await countFor(r, s.B) });
  return out;
}
const tableSizes = async () => new Map(await Promise.all(TABLES.map(async t => [t, await num(`select count(*) from public.${q(t)}`)] as const)));
const cards = (s: Seeded) => one(`select public.crm_contact_merge_cards($1, $2) as r`, [s.K, s.D]).then(r => r.r as { a: Card; b: Card });
const deadSet = async (...emails: unknown[]) => new Set((await db.query(`select email from public.crm_dead_emails where email = any($1::text[])`, [emails.filter(Boolean).map(e => String(e).toLowerCase())])).rows.map(r => r.email as string));

/** Everything that must hold after any real merge, whatever the two cards looked like. */
async function checkMerged(name: string, s: Seeded, before: { snap: Map<string, string[]>; counts: Awaited<ReturnType<typeof counts>>; sizes: Map<string, number>; folds: Map<string, number> }, result: Row,
  opt: { campaign?: unknown[]; campaignSay?: string } = {}) {
  const after = await snapshot();
  // 1. Search every row of every table for the duplicate's id.
  const allowed = new Set(['crm_contact_merges', 'audit_logs']);
  const mentions = TABLES.filter(t => !allowed.has(t) && after.get(t)!.some(r => r.includes(s.D)));
  eq(mentions, [], `${name}: no table still mentions the duplicate`);
  ok(await num(`select count(*) from public.crm_clients where id = $1`, [s.D]) === 0, `${name}: the duplicate card is gone`);

  // 2. Rows that have nothing to do with either card are exactly as they were.
  const quiet = (m: Map<string, string[]>, t: string) => m.get(t)!.filter(r => !r.includes(s.K) && !r.includes(s.D));
  const grows = new Set(['audit_logs', 'crm_note_history']);   // written by triggers: rows are only ever added
  const disturbed = TABLES.filter(t => grows.has(t)
    ? quiet(before.snap, t).some(r => !after.get(t)!.includes(r))
    : JSON.stringify(quiet(before.snap, t)) !== JSON.stringify(quiet(after, t)));
  eq(disturbed, [], `${name}: rows that mention neither card are untouched`);

  // 3. Every link: keeper now has its own rows plus the duplicate's, less the ones combined on a clash.
  const now = await counts(s);
  for (const r of linkRules) {
    const key = `${r.t}.${r.c}`, b = before.counts.get(key)!, a = now.get(key)!, f = before.folds.get(key) ?? 0;
    const plus = key === 'crm_client_activities.client_id' ? 1 : 0;                         // the "Merged with a duplicate card" line
    const kOk = key === 'crm_note_history.entity_id' ? a.K >= b.K + b.D : a.K === b.K + b.D - f + plus;   // a note change adds its own history row
    ok(a.D === 0 && kOk && a.B === b.B, `${name}: ${key} keeper ${b.K}+${b.D}-${f}${plus ? '+1' : ''} → ${a.K}, duplicate → ${a.D}, bystander ${b.B} → ${a.B}`);
    ok(b.D >= 2, `${name}: ${key} was seeded (the duplicate had ${b.D} rows)`);
    if (r.how === 'fold') ok(f >= 1, `${name}: ${key} had a clash to combine (${f})`);
  }

  // 4. Row counts of EVERY table. Anything deleted by a cascade shows up here.
  const delta = new Map<string, number>([['crm_clients', -1], ['crm_contact_merges', 1], ['crm_engagement_cache', -1], ['crm_email_drafts', -2], ['crm_contact_review', -3]]);
  for (const [key, f] of before.folds) { const t = key.split('.')[0]; delta.set(t, (delta.get(t) ?? 0) - f); }
  delta.set('crm_client_activities', (delta.get('crm_client_activities') ?? 0) + 1);   // the "Merged with a duplicate card" line
  const sizes = await tableSizes();
  const loose = new Set(['audit_logs', 'crm_note_history']);                            // written by triggers: only ever more
  const off = TABLES.filter(t => loose.has(t) ? sizes.get(t)! < before.sizes.get(t)! : sizes.get(t)! - before.sizes.get(t)! !== (delta.get(t) ?? 0))
    .map(t => `${t} ${before.sizes.get(t)} → ${sizes.get(t)} (expected ${(delta.get(t) ?? 0) >= 0 ? '+' : ''}${delta.get(t) ?? 0})`);
  eq(off, [], `${name}: every table has exactly the rows it should`);

  // 5. The merge record: who, both cards, what moved, and every combined row in full.
  const rec = await one(`select * from public.crm_contact_merges where keeper = $1 and dup = $2`, [s.K, s.D]);
  ok(rec && rec.merged_by === s.by && rec.dup_before?.id === s.D && rec.keeper_before?.id === s.K && rec.keeper_after?.id === s.K, `${name}: the merge is recorded with both cards as they were`);
  for (const [key, f] of before.folds) {
    const t = key.split('.')[0];
    const kept = (rec.folded as Row[]).filter(x => x.table === t && x.row && JSON.stringify(x.row).includes(s.D));
    ok(kept.length === f, `${name}: ${t} has ${f} combined row(s) kept in full in the record (found ${kept.length})`);
  }
  for (const r of linkRules) {
    const key = `${r.t}.${r.c}`, ids = s.dRows.get(key)!;
    if (!ids.length) continue;
    const moved = new Set<string>((Array.isArray(rec.moved[key]) ? rec.moved[key] : []).map(String));
    const gone = new Set((rec.folded as Row[]).filter(x => x.table === r.t).map(x => String(x.row?.id)));
    ok(ids.every(id => moved.has(String(id)) || gone.has(String(id))), `${name}: ${key} every one of the duplicate's rows is written down as moved or combined`);
  }
  ok(result.ok === true && result.dry === false && result.merge_id === rec.id, `${name}: the answer names the merge record`);
  ok(Number(result.records_moved) > 60, `${name}: the answer counts the moved records (${result.records_moved})`);
  ok(await num(`select count(*) from public.crm_client_activities where client_id = $1 and type = 'note' and agent_id = $2 and note like 'Merged with a duplicate card%'`, [s.K, s.by]) === 1, `${name}: the kept card has a "Merged with a duplicate card" line`);
  ok(await num(`select count(*) from public.audit_logs where action = 'contact_deleted' and (target_id = $1 or metadata::text like '%' || $1 || '%')`, [s.D]) >= 1, `${name}: the delete is in the audit log`);

  // 6. Campaign and action-plan history followed the enrollment that was kept.
  eq((await db.query(`select count(*)::int as n, count(*) filter (where enrollment_id = $2 and client_id = $3)::int as onkeeper from public.crm_campaign_sends where id = any($1::uuid[])`, [s.enroll.dSends, s.enroll.kClash.id, s.K])).rows[0],
    { n: s.enroll.dSends.length, onkeeper: s.enroll.dSends.length }, `${name}: the duplicate's campaign emails are on the keeper's enrollment`);
  eq((await db.query(`select count(*)::int as n, count(*) filter (where enrollment_id = $2 and client_id = $3)::int as onkeeper from public.crm_action_plan_sends where id = any($1::uuid[])`, [s.enroll.dPlanSends, s.enroll.kPlan.id, s.K])).rows[0],
    { n: s.enroll.dPlanSends.length, onkeeper: s.enroll.dPlanSends.length }, `${name}: the duplicate's action-plan emails are on the keeper's enrollment`);
  const ke = await one(`select active, next_send_at, enrolled_at, merge_fields from public.crm_campaign_enrollments where id = $1`, [s.enroll.kClash.id]);
  eq([ke.active, new Date(ke.next_send_at).toISOString(), new Date(ke.enrolled_at).toISOString(), ke.merge_fields],
    opt.campaign ?? [false, '2027-03-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', { a: 'keeper', b: 'dup' }], `${name}: same campaign on both: ${opt.campaignSay ?? (opt.campaign ? 'the keeper\'s own schedule stands (the duplicate only stopped because its address bounced)' : 'stopped wins, later next send, earlier enrolled date')}`);
  const kp = await one(`select current_step, next_step_at, started_at, active from public.crm_action_plan_enrollments where id = $1`, [s.enroll.kPlan.id]);
  eq([kp.current_step, new Date(kp.next_step_at).toISOString(), new Date(kp.started_at).toISOString(), kp.active],
    [3, '2027-05-05T00:00:00.000Z', '2026-02-02T00:00:00.000Z', true], `${name}: same action plan on both: the further-along step wins, with its time`);
  const sheet = await one(`select note from public.crm_client_activities k where client_id = $1 and sheet_doc_id is not null and note like '%keeper%'`, [s.K]);
  eq(sheet?.note, 'note typed on the keeper\nnote typed on the duplicate', `${name}: two notes from one sheet are joined, not dropped`);

  // 7. Lists of ids: the id is swapped in place, once.
  for (const r of arrayRules) {
    const key = `${r.t}.${r.c}`;
    for (const row of s.arrays.get(key)!) {
      const got = (await one(`select ${q(r.c)} as v from public.${q(r.t)} where id = $1`, [row.id])).v as string[];
      const want = row.before[0] === 'own-deal-A' ? [s.X] : row.before[0] === 'own-deal-B' ? []
        : row.before.map(x => (x === s.D ? s.K : x)).filter((x, i, a) => a.indexOf(x) === i);
      eq(got, want, `${name}: ${key} ${JSON.stringify(row.before.map(x => ({ [s.D]: 'dup', [s.K]: 'keeper', [s.B]: 'bystander', [s.X]: 'fourth' }[x] ?? x)))}`);
    }
  }
  // 8. Ids inside json.
  for (const r of jsonRules) {
    eq((await db.query(`select ${q(r.c)}->>$1 as who, count(*)::int as n, bool_and(${q(r.c)}->>'kept' = 'this stays') as rest from public.${q(r.t)} group by 1 order by 1`, [r.k])).rows,
      [{ who: s.B, n: 1, rest: true }, { who: s.K, n: 3, rest: true }].sort((a, b) => a.who.localeCompare(b.who)), `${name}: ${r.t}.${r.c} now names the keeper, the rest of the json untouched`);
  }
  // 9. Drafts.
  const drafts = (await db.query(`select user_id, draft_key, subject, context from public.crm_email_drafts order by subject`)).rows;
  eq(drafts.map(d => [d.subject, d.draft_key, d.context?.id]), [
    ['u1 bystander', `contact:${s.B}:new`, s.B], ['u1 dup', `contact:${s.K}:new`, s.K],
    ['u2 keeper (newer)', `contact:${s.K}:new`, s.K], ['u3 dup (newer)', `contact:${s.K}:new`, s.K],
  ], `${name}: drafts move to the keeper; on a clash the newer one stays`);
  eq((rec.folded as Row[]).filter(x => x.table === 'crm_email_drafts').map(x => x.row?.subject).sort(), ['u2 dup (older)', 'u3 keeper (older)'], `${name}: the two drafts that lost are kept in the record`);
  // 10. Cache and own tables.
  eq((await db.query(`select key from public.crm_engagement_cache`)).rows.map(r => r.key), [s.cacheKeep], `${name}: only the cache entry that mentioned the duplicate is dropped`);
  const lo = (a: string, b: string) => (a < b ? [a, b] : [b, a]);
  eq((await db.query(`select kind, client_a, client_b from public.crm_contact_review order by kind, client_a, client_b`)).rows.map(r => [r.kind, r.client_a, r.client_b]),
    [['not_duplicates', ...lo(s.K, s.B)], ['not_duplicates', ...lo(s.K, s.X)]].sort((a, b) => (a[1] + a[2]).localeCompare(b[1] + b[2])).concat([['skip', s.K, null as unknown as string]]),
    `${name}: "not duplicates" pairs carry over to the keeper; the duplicate's skip goes`);
  eq((await one(`select keeper from public.crm_contact_merges where id = $1`, [s.earlierMerge])).keeper, s.K, `${name}: an earlier merge into the duplicate now leads to the keeper`);
  return rec;
}

/** Anything a fault case added to the structure, taken away again (also after a case that stopped early). */
async function removeFaults() {
  await db.query(`reset role`);
  await seeding(false);
  await db.query(`drop table if exists public.zz_new_thing, public.zz_new_list;
                  drop trigger if exists zz_boom on public.crm_tasks; drop trigger if exists zz_ignore on public.crm_calls;
                  drop function if exists public.zz_boom(); drop function if exists public.zz_ignore()`);
  TABLES = await allTables();
}
async function scenario(title: string, run: () => Promise<void>) {
  console.log(title);
  try { await run(); }
  catch (e) { failed++; fails.push(`${title}: STOPPED EARLY: ${(e as Error).message}`); console.log('  ✗ stopped early: ' + (e as Error).message); }
  finally { await removeFaults(); }
}
async function prepare(s: Seeded) { return { snap: await snapshot(), counts: await counts(s), sizes: await tableSizes(), folds: await expectedFolds(s) }; }

async function main() {
  await db.connect();
  await removeFaults();
  await wipe();
  await db.query(readFileSync(SQL_FILE, 'utf8'));
  TABLES = await allTables();
  // Supabase gives its server key every table; the stand-in role here needs telling.
  await db.query(`grant all on all tables in schema public to service_role; grant usage on schema public to service_role, authenticated, anon`);
  const today = 'Dec 4, 2026';

  // ───────── the two lists of links are the same list ─────────
  const sqlRules = (await one(`select public.crm_contact_link_rules() as r`)).r as Row[];
  eq(sqlRules.map(r => `${r.t}.${r.c}:${r.how}:${r.k ?? ''}`).sort(), RULES.map(r => `${r.t}.${r.c}:${r.how}:${r.k ?? ''}`).sort(), 'the database and the app hold the same list of links');

  // ───────── who may call it: the server's own key and nobody else ─────────
  // (Asked of the database directly. Supabase lets a signed-in browser call any function it has "execute" on.)
  // On this stand-in database the browser roles are also given the tables, as Supabase gives them, so that the only
  // thing standing between a browser and the merge is the function's own permission.
  await db.query(`grant all on all tables in schema public to authenticated, anon;
                  revoke all on table public.crm_contact_merges, public.crm_contact_review from authenticated, anon`);
  const fns = ['crm_merge_contacts(uuid, uuid, uuid, jsonb, jsonb, boolean)', 'crm_contact_link_counts(uuid[])', 'crm_contact_merge_cards(uuid, uuid)', 'crm_contact_link_rules()'];
  for (const fn of fns) {
    const r = await one(`select has_function_privilege('anon', $1, 'execute') as anon, has_function_privilege('authenticated', $1, 'execute') as authed, has_function_privilege('service_role', $1, 'execute') as server`, ['public.' + fn]);
    eq([r.anon, r.authed, r.server], [false, false, true], `${fn.split('(')[0]}: only the server's key may call it`);
  }
  for (const t of ['crm_contact_merges', 'crm_contact_review']) {
    const r = await one(`select has_table_privilege('anon', $1, 'select') or has_table_privilege('authenticated', $1, 'select') or has_table_privilege('authenticated', $1, 'insert') as browser,
                                (select relrowsecurity from pg_class where oid = $1::regclass) as rls, (select count(*)::int from pg_policies where schemaname = 'public' and tablename = $2) as policies`, ['public.' + t, t]);
    eq([r.browser, r.rls, r.policies], [false, true, 0], `${t}: no browser access, row security on, no policies`);
  }

  // ───────── 1. CONTROL: keeper has no email; the duplicate has one and has unsubscribed ─────────
  await scenario('1. control: every link, every clash, unsubscribe carried, email taken over', async () => {
    const s = await seed(
      { phone: '(210) 555-0101', business_name: 'ZZT Holdings LLC', tags: ['Owner'], notes: 'keeper note', agent_id: AGENT_A, created_at: '2026-05-05T00:00:00Z' },
      { email: 'zzt-dup@example.test', extra_emails: ['zzt-second@example.test'], phone: '210-555-0199', cell_phone: '2105550101', business_name: 'ZZT Holdings, L.L.C.',
        unsubscribed_at: '2026-10-10T10:00:00Z', tags: ['Tenant', 'owner'], notes: 'duplicate note', agent_id: AGENT_B, unsubscribe_token: 'zzt-token-' + randomUUID(),
        address: '1 Test St', city: 'Boerne', state: 'TX', zip: '78006', created_at: '2026-01-01T00:00:00Z', lead_hold: true });
    await db.query(`update public.crm_clients set tagged_contact_ids = array[$2::uuid, $3::uuid] where id = $1`, [s.K, s.D, s.X]);   // the keeper tags the duplicate
    await db.query(`update public.crm_clients set tagged_contact_ids = array[$2::uuid, $3::uuid] where id = $1`, [s.D, s.K, s.B]);
    const before = await prepare(s);
    const two = await cards(s);
    const plan = planMerge(two.a, two.b, { deadEmails: await deadSet(two.a.email, two.b.email, ...((two.b.extra_emails as string[]) ?? [])), today });
    ok(plan.warnings.some(w => w.kind === 'unsubscribe') && plan.warnings.some(w => w.kind === 'held-lead') && plan.warnings.some(w => w.kind === 'owner'), 'control: the plan warns about the unsubscribe, the held lead and the two owners');
    const expect = JSON.parse(JSON.stringify({ keeper: two.a, dup: two.b }));

    // The preview does the whole thing and leaves nothing behind.
    await db.query(`set role service_role`);
    const dry = await merge(s.K, s.D, s.by, plan.patch, expect, true);
    ok(dry.dry === true && dry.ok === true && !('merge_id' in dry) && dry.keeper?.email === 'zzt-dup@example.test', 'control: the preview reports the result');
    const changed = sameSnapshot(before.snap, await snapshot());
    ok(!changed, `control: the preview changed nothing (table ${changed} did)`);

    const res = await merge(s.K, s.D, s.by, plan.patch, expect, false);
    await db.query(`reset role`);
    eq(res.records_moved, dry.records_moved, 'control: the preview and the merge count the same records');
    eq(res.moved, dry.moved, 'control: the preview and the merge list the same moves');
    await checkMerged('control', s, before, res);
    const k = await one(`select * from public.crm_clients where id = $1`, [s.K]);
    eq(k.email, 'zzt-dup@example.test', 'control: the keeper had no email and takes the duplicate\'s');
    eq(k.extra_emails, ['zzt-second@example.test'], 'control: the duplicate\'s second address is kept');
    eq(new Date(k.unsubscribed_at).toISOString(), '2026-10-10T10:00:00.000Z', 'control: the unsubscribe is carried, with its date');
    eq([k.phone, k.cell_phone], ['(210) 555-0101', '(210) 555-0199'], 'control: the duplicate\'s other number fills the empty slot; the shared number is not repeated');
    eq(k.tags, ['Owner', 'Tenant'], 'control: tags from both, once');
    eq([k.address, k.city, k.zip], ['1 Test St', 'Boerne', '78006'], 'control: the address comes over whole');
    eq(new Date(k.created_at).toISOString(), '2026-01-01T00:00:00.000Z', 'control: the earlier created date');
    eq([...k.tagged_contact_ids].sort(), [s.X, s.B].sort(), 'control: contacts tagged on either card, never the two cards themselves');
    ok(k.notes.startsWith('keeper note') && k.notes.includes('duplicate note'), 'control: both notes are on the kept card');
    ok(k.agent_id === two.a.agent_id && k.assigned_agent_ids.includes(two.b.agent_id), 'control: the keeper keeps its owner, the other owner stays on as a backup');
    ok(k.lead_hold !== true, 'control: the keeper is not put on hold');
    ok(k.unsubscribe_token === two.a.unsubscribe_token, 'control: the keeper\'s own unsubscribe code is unchanged');
    const rec = await one(`select dup_unsubscribe_token, dup_emails from public.crm_contact_merges where keeper = $1 and dup = $2`, [s.K, s.D]);
    eq([rec.dup_unsubscribe_token, [...rec.dup_emails].sort()], [two.b.unsubscribe_token, ['zzt-dup@example.test', 'zzt-second@example.test']], 'control: the duplicate\'s unsubscribe code and addresses are in the record');
    ok(await num(`select count(*) from public.crm_note_history where entity_type = 'client' and entity_id = $1 and edited_by = $2`, [s.K, s.by]) >= 1, 'control: the note change is signed by the person who merged');
  });

  // ───────── 2. A bounced duplicate does not stop a working address ─────────
  await scenario('2. bounced duplicate: the keeper stays mailable and its address is not dead-listed', async () => {
    const s = await seed({ email: 'zzt-good@example.test' }, { email: 'zzt-dead@example.test', tags: ['Broker'] });
    // The keeper is still being mailed by the campaign both cards are in.
    await db.query(`update public.crm_campaign_enrollments set active = true where id = $1`, [s.enroll.kClash.id]);
    // The bounce arrives: the address goes on the dead list, and the database's own trigger stops the duplicate
    // (unsubscribed, "Dead Email" tag, its campaign enrollments switched off).
    await ins('crm_dead_emails', { email: 'zzt-dead@example.test', reason: 'hard bounce' });
    const stopped = await one(`select unsubscribed_at, tags from public.crm_clients where id = $1`, [s.D]);
    ok(stopped.unsubscribed_at && stopped.tags.includes('Dead Email'), 'bounced: (set-up) the dead list stopped the duplicate by itself');
    await db.query(`update public.email_tracking_events set event_type = 'bounce', occurred_at = now() - interval '2 hours' where client_id = $1`, [s.D]);
    const before = await prepare(s);
    const two = await cards(s);
    const plan = planMerge(two.a, two.b, { deadEmails: await deadSet(two.a.email, two.b.email), today });
    ok(plan.warnings.some(w => w.kind === 'bounced') && !('unsubscribed_at' in plan.patch), 'bounced: the plan leaves the keeper mailable and says why');
    const res = await merge(s.K, s.D, s.by, plan.patch, { keeper: two.a, dup: two.b });
    await checkMerged('bounced', s, before, res, { campaign: [true, '2027-02-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', { a: 'keeper', b: 'dup' }] });
    const k = await one(`select * from public.crm_clients where id = $1`, [s.K]);
    eq([k.email, k.unsubscribed_at, k.extra_emails ?? []], ['zzt-good@example.test', null, []], 'bounced: the keeper keeps its address, is not stopped, and does not take the dead address');
    eq(k.tags, ['Broker'], 'bounced: the "Dead Email" tag does not come over');
    ok(k.notes.includes('zzt-dead@example.test'), 'bounced: the old address is written in the notes');
    eq((await db.query(`select email from public.crm_dead_emails order by 1`)).rows.map(r => r.email), ['zzt-dead@example.test'], 'bounced: the keeper\'s working address was NOT added to the dead list');
    ok(await num(`select count(*) from public.email_tracking_events where client_id = $1 and event_type = 'bounce'`, [s.K]) >= 2, 'bounced: the bounce records themselves moved to the keeper');
  });

  // ───────── 2b. A duplicate that unsubscribed, and also has a bounce on file from today ─────────
  // The database has a trigger that dead-lists a card's address when the card is stopped and has a fresh bounce.
  // The keeper is stopped by this merge (the person asked), but the bounce was the DUPLICATE's address, not the keeper's.
  await scenario('2b. unsubscribed duplicate with a fresh bounce: the keeper is stopped, its address is not called dead', async () => {
    const s = await seed({ email: 'zzt-good2@example.test' }, { email: 'zzt-other2@example.test', unsubscribed_at: '2026-12-01T00:00:00Z' });
    await db.query(`update public.email_tracking_events set event_type = 'bounce', occurred_at = now() - interval '2 hours' where client_id = $1`, [s.D]);
    const before = await prepare(s);
    const two = await cards(s);
    const plan = planMerge(two.a, two.b, { deadEmails: await deadSet(two.a.email, two.b.email), today });
    const res = await merge(s.K, s.D, s.by, plan.patch, { keeper: two.a, dup: two.b });
    await checkMerged('unsubscribed + bounce', s, before, res);
    const k = await one(`select email, unsubscribed_at, extra_emails from public.crm_clients where id = $1`, [s.K]);
    eq([k.email, new Date(k.unsubscribed_at).toISOString(), k.extra_emails], ['zzt-good2@example.test', '2026-12-01T00:00:00.000Z', ['zzt-other2@example.test']], 'unsubscribed + bounce: the keeper is unsubscribed and holds both addresses');
    eq((await db.query(`select email from public.crm_dead_emails`)).rows.map(r => r.email), [], 'unsubscribed + bounce: the keeper\'s address was NOT put on the dead list');
  });

  // ───────── 3. No fields to write at all (the plain moves on their own) ─────────
  await scenario('3. empty patch: the moves alone', async () => {
    const s = await seed({ email: 'zzt-k3@example.test' }, { email: 'zzt-d3@example.test' });
    await db.query(`update public.crm_clients set tagged_contact_ids = array[$2::uuid, $3::uuid] where id = $1`, [s.K, s.D, s.X]);
    const before = await prepare(s);
    const res = await merge(s.K, s.D, s.by);
    await checkMerged('empty patch', s, before, res);
    const k = await one(`select email, tagged_contact_ids from public.crm_clients where id = $1`, [s.K]);
    eq([k.email, k.tagged_contact_ids], ['zzt-k3@example.test', [s.X]], 'empty patch: the keeper does not end up tagging itself');
  });

  // ───────── 4. Refusals: each one must change nothing ─────────
  await scenario('4. refusals', async () => {
    const s = await seed({ email: 'zzt-k4@example.test', unsubscribed_at: null }, { email: 'zzt-d4@example.test', unsubscribed_at: '2026-09-09T00:00:00Z' });
    const two = await cards(s);
    const stop = { unsubscribed_at: '2026-09-09T00:00:00Z' };
    await refuses('SAME_CARD', 'the same card twice', () => merge(s.K, s.K, s.by));
    await refuses('NOT_FOUND', 'a card that does not exist', () => merge(s.K, randomUUID(), s.by));
    await refuses('BAD_PATCH', 'a patch that sets the id', () => merge(s.K, s.D, s.by, { ...stop, id: randomUUID() }));
    await refuses('BAD_PATCH', 'a patch that sets the unsubscribe code', () => merge(s.K, s.D, s.by, { ...stop, unsubscribe_token: 'x' }));
    await refuses('BAD_PATCH', 'a patch with a field that is not on a card', () => merge(s.K, s.D, s.by, { ...stop, not_a_field: 1 }));
    await refuses('WOULD_REOPEN', 'the duplicate asked to unsubscribe and the patch forgets it', () => merge(s.K, s.D, s.by, {}));
    await refuses('WOULD_REOPEN', 'the duplicate asked to unsubscribe and its address moves over unstopped', () => merge(s.K, s.D, s.by, { extra_emails: ['zzt-d4@example.test'] }));
    await refuses('CHANGED', 'a card edited after the preview', async () => {
      const stale = { keeper: { ...two.a, notes: 'what the preview showed' }, dup: two.b };
      await merge(s.K, s.D, s.by, stop, stale);
    });
    for (const role of ['authenticated', 'anon']) {
      await refuses('permission denied for function crm_merge_contacts', `a signed-in browser (${role}) calling the merge directly`, async () => {
        await db.query(`set role ${role}`);
        try { await merge(s.K, s.D, s.by, stop); } finally { await db.query(`reset role`); }
      });
    }

    // A stopped keeper can never be made mailable.
    await db.query(`update public.crm_clients set unsubscribed_at = '2026-08-08T00:00:00Z' where id = $1`, [s.K]);
    await refuses('WOULD_REOPEN', 'a patch that lifts the keeper\'s own unsubscribe', () => merge(s.K, s.D, s.by, { unsubscribed_at: null }));
    await db.query(`update public.crm_clients set unsubscribed_at = null where id = $1`, [s.K]);

    // A duplicate on the dead list whose address would land on a mailable keeper.
    await ins('crm_dead_emails', { email: 'zzt-d4@example.test', reason: 'hard bounce' });
    await refuses('WOULD_REOPEN', 'a bounced address carried onto a mailable keeper', () => merge(s.K, s.D, s.by, { extra_emails: ['ZZT-D4@example.test'] }));
    await db.query(`delete from public.crm_dead_emails`);

    // A different workspace.
    await db.query(`update public.crm_clients set business_unit = 'residential' where id = $1`, [s.D]);
    await refuses('DIFFERENT_WORKSPACE', 'cards in two workspaces', () => merge(s.K, s.D, s.by, stop));
    await db.query(`update public.crm_clients set business_unit = 'commercial' where id = $1`, [s.D]);

    // A link added to the database later, which this file has no rule for.
    await db.query(`create table public.zz_new_thing (id uuid primary key default gen_random_uuid(), client_id uuid references public.crm_clients(id) on delete cascade)`);
    TABLES = await allTables();
    await ins('zz_new_thing', { client_id: s.D });
    await refuses('UNKNOWN_LINK', 'a new table that points at contacts', () => merge(s.K, s.D, s.by, stop));
    await db.query(`drop table public.zz_new_thing; create table public.zz_new_list (id uuid primary key default gen_random_uuid(), cc_contact_ids uuid[])`);
    TABLES = await allTables();
    await refuses('UNKNOWN_LINK', 'a new list-of-contacts column with no declared link', () => merge(s.K, s.D, s.by, stop));
    await db.query(`drop table public.zz_new_list`);
    TABLES = await allTables();

    // Something breaks half way (here: the task table refuses the change). Everything already moved must come back.
    await db.query(`create function public.zz_boom() returns trigger language plpgsql as $f$ begin raise exception 'ZZ_BOOM half way'; end $f$;
                    create trigger zz_boom before update on public.crm_tasks for each row execute function public.zz_boom()`);
    await refuses('ZZ_BOOM', 'a failure half way through', () => merge(s.K, s.D, s.by, stop));
    await db.query(`drop trigger zz_boom on public.crm_tasks; drop function public.zz_boom()`);

    // A move that silently does not happen (here: the calls table ignores the change). The recount must catch it.
    await db.query(`create function public.zz_ignore() returns trigger language plpgsql as $f$ begin return old; end $f$;
                    create trigger zz_ignore before update on public.crm_calls for each row execute function public.zz_ignore()`);
    await refuses('LEFT_BEHIND', 'records that did not move', () => merge(s.K, s.D, s.by, stop));
    await db.query(`drop trigger zz_ignore on public.crm_calls; drop function public.zz_ignore()`);

    // And with every fault taken away again, the same pair merges cleanly.
    const before = await prepare(s);
    const fresh = await cards(s);
    const res = await merge(s.K, s.D, s.by, stop, JSON.parse(JSON.stringify({ keeper: fresh.a, dup: fresh.b })));
    // (The dead-list fault above switched the duplicate's campaign enrollment off, as it does in real life, so the
    //  combined enrollment keeps the keeper's next-send date.)
    await checkMerged('after the faults are removed', s, before, res, { campaign: [false, '2027-02-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', { a: 'keeper', b: 'dup' }], campaignSay: 'a stopped duplicate adds no send date' });
  });

  // ───────── 5. Counts for the merge window ─────────
  await scenario('5. the counts shown in the merge window', async () => {
    const s = await seed({ email: 'zzt-k5@example.test' }, { email: 'zzt-d5@example.test' });
    const c = (await one(`select public.crm_contact_link_counts($1::uuid[]) as r`, [[s.K, s.D]])).r as Record<string, Record<string, number>>;
    const mine = await counts(s);
    ok(linkRules.every(r => (c[s.D][`${r.t}.${r.c}`] ?? 0) === mine.get(`${r.t}.${r.c}`)!.D && (c[s.K][`${r.t}.${r.c}`] ?? 0) === mine.get(`${r.t}.${r.c}`)!.K), 'the counts shown in the merge window match the rows');
    ok(arrayRules.every(r => c[s.D][`${r.t}.${r.c}`] >= 3) && jsonRules.every(r => c[s.D][`${r.t}.${r.c}`] === 2) && c[s.D]['crm_email_drafts.draft_key'] === 3, 'the counts include lists, json and drafts');
  });

  await wipe();
  await db.end();
  console.log(failed ? `\n${failed} FAILED, ${passed} passed\n - ${fails.map(f => f.split('\n')[0]).join('\n - ')}` : `\nall ${passed} checks passed`);
  process.exit(failed ? 1 : 0);
}
main().catch(async e => { console.log('TEST CRASHED:', e?.message ?? e); try { await db.end(); } catch { /* closing */ } process.exit(2); });
