/* The email draft guard, end to end, on a THROWAWAY Postgres that holds the CRM's structure and no real rows:
     · the real server rules      src/lib/draft-guard-server.ts   (saves, discards, "being sent" claims: every write conditional)
     · the real API route         src/app/api/crm/email-drafts/route.ts   (sign-in and the database client are the only stand-ins)
     · the real browser store     src/lib/email-drafts.ts   (loaded once per pretend window, each with its own storage, network and clock)
   It deletes every email draft in that database, so it refuses any host but this computer and any database that holds a login it
   did not make itself.

     DRAFT_TEST_DB=postgres://postgres:throwaway@127.0.0.1:55432/crm \
     PG_MODULE=/abs/path/to/node_modules/pg  npx tsx scripts/draft-guard-flow.test.ts

   A deliberately broken copy of a file must make this test FAIL. Point one of these at the copy:
     DRAFT_GUARD_MODULE  DRAFT_SERVER_MODULE  DRAFT_STORE_MODULE  DRAFT_ROUTE_MODULE

   What it proves:
     · one window: save, save again, discard; a stale save or discard changes nothing and is told what is stored now
     · windows that have not been reloaded keep working but can never replace, remove or bring back a reloaded window's draft
     · sending: one version can be claimed once; while it is on its way nothing saves over it; once sent it cannot be saved back,
       sent again or brought back; a send that died half way reads "may have gone out", never "send it again"
     · the same moment: of two saves, two creates, two claims, a save and a discard, exactly one wins, every time
     · two devices and two tabs: a clean copy follows the server; unsaved text is never dropped and never overwrites a version it
       has not seen; "sent elsewhere" and "discarded elsewhere" are told apart; a late discard cannot remove the next email of the
       same name; a discard made offline is retried, not undone
     · a long random run of edits, saves, syncs, discards, sends and lost connections across three windows never breaks those rules
*/
/* eslint-disable @typescript-eslint/no-explicit-any */
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

const need = createRequire(import.meta.url);
const ROOT = process.cwd();
const url = process.env.DRAFT_TEST_DB || '';
const host = (() => { try { return new URL(url).hostname; } catch { return ''; } })();
if (!url || !['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host)) {
  console.log('SKIPPED: set DRAFT_TEST_DB to a throwaway Postgres on this computer (127.0.0.1). It is never run anywhere else.');
  process.exit(url ? 1 : 0);
}
// The "pg" driver is not one of the CRM's own packages: point PG_MODULE at any copy on this computer.
const pg = need(process.env.PG_MODULE || 'pg');
const { NextRequest } = need('next/server');
const esbuild = need(need.resolve('esbuild', { paths: [path.join(ROOT, 'node_modules/tsx')] }));

let failed = 0, passed = 0, section = '';
const sect = (s: string) => { section = s; };
function ok(cond: unknown, what: string) { if (cond) passed++; else { failed++; console.log(`  ✗ [${section}] ${what}`); } }
function eq(a: unknown, b: unknown, what: string) { ok(JSON.stringify(a) === JSON.stringify(b), `${what}\n      got      ${JSON.stringify(a)}\n      expected ${JSON.stringify(b)}`); }
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const tick = () => sleep(0);

// ── the code under test, bundled so each pretend window gets its own copy of the browser store ─────────────────────────────────
const SWAP: Record<string, string | undefined> = {
  '@/lib/draft-guard': process.env.DRAFT_GUARD_MODULE, '@/lib/draft-guard-server': process.env.DRAFT_SERVER_MODULE,
  '@/lib/email-drafts': process.env.DRAFT_STORE_MODULE, '@/app/api/crm/email-drafts/route': process.env.DRAFT_ROUTE_MODULE,
};
// The only stand-ins: who is signed in (the test says so in the Authorization header) and which database client the route gets.
const STUBS: Record<string, string> = {
  '@/lib/crm-auth': `import { NextResponse } from 'next/server';
    export async function getCrmContext(req: any) { const m = /^Bearer (.+)$/.exec(req.headers.get('authorization') || ''); return m ? { userId: m[1] } : null; }
    export const unauthorized = () => NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    export const dbError = (_tag: string, e: any) => NextResponse.json({ error: String(e?.message ?? e) }, { status: 500 });`,
  '@/lib/supabase-admin': `export const adminClient = () => (globalThis as any).__draftFlowDb();`,
};
const paths = { name: 'paths', setup(b: any) {
  b.onResolve({ filter: /^@\// }, (a: { path: string }) => {
    if (a.path in STUBS) return { path: a.path, namespace: 'stub' };
    if (SWAP[a.path]) return { path: path.resolve(SWAP[a.path]!) };
    const base = path.join(ROOT, 'src', a.path.slice(2));
    for (const ext of ['.ts', '.tsx', '/index.ts']) if (existsSync(base + ext)) return { path: base + ext };
    return { errors: [{ text: `cannot find ${a.path}` }] };
  });
  b.onLoad({ filter: /.*/, namespace: 'stub' }, (a: { path: string }) => ({ contents: STUBS[a.path], loader: 'ts', resolveDir: ROOT }));
} };
async function bundle(entry: string): Promise<string> {
  const r = await esbuild.build({ stdin: { contents: entry, resolveDir: ROOT, loader: 'ts' }, bundle: true, write: false, format: 'cjs', platform: 'node', external: ['next/server'], logLevel: 'silent', plugins: [paths] });
  return r.outputFiles[0].text;
}
function load(code: string, g: Record<string, unknown> = {}): any {
  const m = { exports: {} as any };
  new Function('module', 'exports', 'require', ...Object.keys(g), code)(m, m.exports, need, ...Object.values(g));
  return m.exports;
}

// ── a stand-in for the Supabase client: the handful of calls the guard makes, turned into SQL and run on the real database ──────
// Run as the server's own role (service_role), over several connections, so two calls at the same moment really do overlap.
const ident = (s: string) => { if (!/^[a-z_][a-z0-9_]*$/.test(s)) throw new Error('bad name ' + s); return `"${s}"`; };
class Q {
  op: 'select' | 'insert' | 'update' | 'delete' = 'select'; cols = '*'; ret: string | null = null; vals: Record<string, unknown> = {};
  wh: Array<[string, string, unknown]> = []; ord = ''; lim = 0; one = false;
  constructor(private pool: { query: (sql: string, p: unknown[]) => Promise<{ rows: any[] }> }, private table: string, private hook?: (op: string, table: string) => Promise<void>) {}
  select(c = '*') { if (this.op === 'select') this.cols = c; else this.ret = c; return this; }
  insert(v: Record<string, unknown>) { this.op = 'insert'; this.vals = v; return this; }
  update(v: Record<string, unknown>) { this.op = 'update'; this.vals = v; return this; }
  delete() { this.op = 'delete'; return this; }
  eq(c: string, v: unknown) { this.wh.push([c, '=', v]); return this; }
  lt(c: string, v: unknown) { this.wh.push([c, '<', v]); return this; }
  gte(c: string, v: unknown) { this.wh.push([c, '>=', v]); return this; }
  order(c: string, o?: { ascending?: boolean }) { this.ord = ` order by ${ident(c)} ${o?.ascending === false ? 'desc' : 'asc'}`; return this; }
  limit(n: number) { this.lim = n; return this; }
  maybeSingle() { this.one = true; return this; }
  then(res: (v: any) => any, rej?: (e: any) => any) { return this.run().then(res, rej); }
  private async run() {
    const p: unknown[] = []; const ph = (v: unknown) => { p.push(v); return `$${p.length}`; };
    const list = (c: string) => (c.trim() === '*' ? '*' : c.split(',').map(x => ident(x.trim())).join(', '));
    const where = () => (this.wh.length ? ' where ' + this.wh.map(([c, o, v]) => `${ident(c)} ${o} ${ph(v)}`).join(' and ') : '');
    const t = `public.${ident(this.table)}`; const keys = Object.keys(this.vals);
    const inner = this.op === 'insert' ? `insert into ${t} (${keys.map(ident).join(', ')}) values (${keys.map(k => ph(this.vals[k])).join(', ')}) returning *`
      : this.op === 'update' ? `update ${t} set ${keys.map(k => `${ident(k)} = ${ph(this.vals[k])}`).join(', ')}${where()} returning *`
      : this.op === 'delete' ? `delete from ${t}${where()} returning *` : '';
    // to_jsonb gives numbers and times the way the real API does (a bigint as a number, a time as text with its zone).
    const sql = this.op === 'select' ? `select to_jsonb(t) as j from (select ${list(this.cols)} from ${t}${where()}${this.ord}${this.lim ? ` limit ${this.lim}` : ''}) t`
      : `with x as (${inner}) select to_jsonb(y) as j from (select ${list(this.ret ?? '*')} from x) y`;
    try {
      if (this.hook) await this.hook(this.op, this.table);
      const rows = (await this.pool.query(sql, p)).rows.map(r => r.j);
      if (this.op !== 'select' && this.ret === null) return { data: null, error: null };
      if (this.one) return rows.length > 1 ? { data: null, error: { code: 'PGRST116', message: 'more than one row' } } : { data: rows[0] ?? null, error: null };
      return { data: rows, error: null };
    } catch (e: any) { return { data: null, error: { code: String(e?.code ?? ''), message: String(e?.message ?? e) } }; }
  }
}
/** `hook` runs just before each call reaches the database: the test uses it to make something else happen in exactly that gap. */
const makeDb = (pool: any, hook?: (op: string, table: string) => Promise<void>): any => ({ from: (table: string) => new Q(pool, table, hook) });

// ── a clock the test can move forward (the store's "untouched for 15 seconds" rule) ───────────────────────────────────────────
let skew = 0; let frozen: number | null = null;
class Clock extends Date {
  constructor(...a: any[]) { if (a.length) super(...(a as [any])); else super(frozen ?? Date.now() + skew); }
  static now() { return frozen ?? Date.now() + skew; }
}

type DraftText = { subject: string; to: string; moreTo: string; cc: string; bcc: string; bodyHtml: string };
type Tab = { s: any; win: EventTarget; events: any[]; changes: number };
type Browser = ReturnType<typeof makeBrowser>;
let server: { route: any; guard: any; rules: any }; let storeCode = '';

/** One browser on one device: its own storage and network, any number of tabs that share them. */
function makeBrowser(user: string, seed: Record<string, unknown> = {}) {
  const data = new Map<string, string>(Object.entries(seed).map(([k, v]) => [k, JSON.stringify(v)]));
  const tabs: Tab[] = []; const chans = new Set<any>();
  const b = {
    user, data, tabs, calls: [] as string[], offline: false, gate: null as Promise<void> | null, failDiscards: false,
    canned: null as null | { status: number; body: unknown },   // the server "answers" this instead (an outage)
    meta: (key: string) => (JSON.parse(data.get('crm_email_drafts_meta_v1') || '{}')[key] ?? null) as null | { rev: number | null; syncedAt: number | null; hold?: any; del?: true },
    list: (name: string) => JSON.parse(data.get(name) || '[]') as string[],
    tab(token: string = user): Tab {
      const win = new EventTarget();
      const localStorage = {
        getItem: (k: string) => (data.has(k) ? data.get(k)! : null),
        setItem: (k: string, v: string) => { data.set(k, String(v)); for (const t of tabs) if (t.win !== win) t.win.dispatchEvent(Object.assign(new Event('storage'), { key: k })); },
        removeItem: (k: string) => { data.delete(k); },
      };
      class BC {
        onmessage: ((e: { data: unknown }) => void) | null = null;
        constructor(public name: string) { chans.add(this); }
        postMessage(d: unknown) { const copy = JSON.parse(JSON.stringify(d)); for (const c of chans) if (c !== this && c.name === this.name) queueMicrotask(() => c.onmessage?.({ data: copy })); }
        close() { chans.delete(this); }
      }
      const fetch = async (u: string, init: any = {}) => {
        const method = init.method ?? 'GET';
        b.calls.push(`${method} ${u}`);
        if (b.offline) throw new TypeError('Failed to fetch');
        if (b.gate) await b.gate;
        if (b.canned) return new Response(JSON.stringify(b.canned.body), { status: b.canned.status });
        if (b.failDiscards && method === 'DELETE') return new Response('{"error":"boom"}', { status: 500 });
        return server.route[method](new NextRequest('http://crm.test' + u, { method, headers: init.headers, ...(init.body ? { body: init.body } : {}) }));
      };
      const s = load(storeCode, { window: win, localStorage, fetch, BroadcastChannel: BC, Date: Clock });
      s.setDraftAuth(token);
      const t: Tab = { s, win, events: [], changes: 0 };
      s.onDraftEvent((e: any) => t.events.push(e)); s.onDraftsChanged(() => { t.changes++; });
      tabs.push(t); return t;
    },
  };
  return b;
}
const gate = () => { let open!: () => void; const p = new Promise<void>(r => { open = r; }); return { p, open }; };

(async () => {
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  const strangers = Number((await admin.query(`select count(*)::int as n from public.crm_profiles where email not like '%@example.test'`)).rows[0].n);
  if (strangers) { console.log(`REFUSED: this database holds ${strangers} login(s) this test did not make. It only runs on a throwaway database.`); process.exit(1); }

  // Set up like the live project (new tables are handed to the browser roles and the server by default), then the guard's own file.
  await admin.query(`
    alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
    alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
    alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
    grant usage on schema public to anon, authenticated, service_role;
    grant all on public.crm_email_drafts, public.crm_profiles to service_role;
    revoke all on public.crm_email_drafts from anon, authenticated;`);
  const hasGuard = (await admin.query(`select exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'crm_email_drafts' and column_name = 'rev') as x`)).rows[0].x;
  if (!hasGuard) {
    try { await admin.query(readFileSync(path.join(ROOT, 'supabase/email-draft-guard-2026-12.sql'), 'utf8')); }
    catch (e: any) { await admin.query('rollback').catch(() => {}); console.log(`FAILED: the guard's database file did not apply: ${e.message}`); process.exit(1); }
  }
  const U1 = randomUUID(), U2 = randomUUID();
  await admin.query(`delete from public.crm_email_draft_sent; delete from public.crm_email_drafts`);
  await admin.query(`delete from public.crm_profiles where email like '%@example.test'`);
  await admin.query(`delete from auth.users where email like '%@example.test'`);
  for (const id of [U1, U2]) {
    await admin.query(`insert into auth.users (id, email) values ($1, $2)`, [id, `zzt-${id}@example.test`]);
    await admin.query(`insert into public.crm_profiles (id, email, first_name, last_name, role) values ($1, $2, 'ZZT', 'Agent', 'agent')`, [id, `zzt-${id}@example.test`]);
  }

  const pool = new pg.Pool({ connectionString: url, max: 12, options: '-c role=service_role' });
  const db = makeDb(pool);
  sect('setup');
  eq((await pool.query('select current_user as u')).rows[0].u, 'service_role', 'the stand-in for the server works as the server\'s own database role, with only its rights');
  const deadDb = makeDb({ query: async () => { throw Object.assign(new Error('connection lost'), { code: '08006' }); } });
  (globalThis as any).__draftFlowDb = () => db;

  server = load(await bundle(`export * as route from '@/app/api/crm/email-drafts/route'; export * as guard from '@/lib/draft-guard-server'; export * as rules from '@/lib/draft-guard';`));
  storeCode = await bundle(`export * from '@/lib/email-drafts';`);
  const G = server.guard;
  const S = (u: string, k: string, body: string, base: number | null | undefined, extra: Record<string, unknown> = {}) =>
    G.saveGuarded(db, u, k, { subject: 'Lease terms', to_emails: 'pat@example.test', more_to: '', cc_emails: '', bcc_emails: '', body_html: body, context: { kind: 'dock' }, ...extra }, base);
  const D = (u: string, k: string, base: number | null | undefined) => G.discardGuarded(db, u, k, base);
  const CL = (u: string, k: string | null, rev: number | null | undefined) => G.claimForSend(db, u, k, rev);

  // What is really stored, read by the test's own connection.
  const stored = async (u: string, k: string) => {
    const r = (await admin.query(`select rev, subject, to_emails, more_to, cc_emails, bcc_emails, body_html, context from public.crm_email_drafts where user_id = $1 and draft_key = $2`, [u, k])).rows[0];
    return r ? { rev: Number(r.rev), body: r.body_html as string, v: r.context?.v ?? null, text: { subject: r.subject, to: r.to_emails, moreTo: r.more_to, cc: r.cc_emails, bcc: r.bcc_emails, bodyHtml: r.body_html } as DraftText } : null;
  };
  const brief = async (u: string, k: string) => { const r = await stored(u, k); return r ? { rev: r.rev, body: r.body } : null; };
  const marks = async (u: string, k: string) => (await admin.query(`select rev, how from public.crm_email_draft_sent where user_id = $1 and draft_key = $2 order by rev`, [u, k])).rows.map((r: any) => `${Number(r.rev)}:${r.how}`);
  const age = (u: string, k: string, interval: string) => admin.query(`update public.crm_email_draft_sent set sent_at = now() - $3::interval where user_id = $1 and draft_key = $2`, [u, k, interval]);

  // ═══ 1. One window ═══════════════════════════════════════════════════════════════════════════════════════════════════════
  sect('one window');
  {
    const K = 'dock:pat@example.test:one';
    const a = await S(U1, K, '<p>one</p>', null);
    ok(a.ok && typeof a.rev === 'number' && typeof a.updated_at === 'string', 'a new draft is created and its version comes back');
    const r1 = a.rev as number;
    const s1 = await stored(U1, K);
    ok(s1 && s1.rev === r1 && s1.body === '<p>one</p>' && s1.v === 2, 'it is stored, stamped as saved through the guard');
    const b = await S(U1, K, '<p>two</p>', r1);
    ok(b.ok && b.rev > r1, 'saving over the version you have works and makes a higher version');
    const r2 = b.rev as number;
    const c = await S(U1, K, '<p>three</p>', r1);
    ok(!c.ok && c.code === 'CHANGED' && c.draft?.rev === r2 && c.draft?.body_html === '<p>two</p>', 'a save that names an old version is refused and told what is stored now');
    eq(await brief(U1, K), { rev: r2, body: '<p>two</p>' }, '… and it wrote nothing');
    const d = await S(U1, K, '<p>three</p>', null);
    ok(!d.ok && d.code === 'CHANGED', '"this is a new draft" does not replace one that is already there');
    const e = await S(U1, K, '<p>three</p>', r2 + 100000);
    ok(!e.ok && e.code === 'CHANGED', 'a version that never existed is refused');
    eq(await brief(U1, K), { rev: r2, body: '<p>two</p>' }, 'still untouched');
    const f = await D(U1, K, r1);
    ok(!f.ok && f.code === 'CHANGED' && f.draft?.rev === r2, 'a discard that names an old version is refused');
    const g = await D(U1, K, null);
    ok(!g.ok && g.code === 'CHANGED', 'a discard that names no version at all is refused');
    eq(await brief(U1, K), { rev: r2, body: '<p>two</p>' }, 'the draft is still there');
    // Another person with the same draft name: entirely separate.
    const o = await S(U2, K, '<p>other person</p>', null);
    ok(o.ok, 'another person can have a draft of the same name');
    ok(!(await S(U2, K, '<p>x</p>', r2)).ok, 'their window cannot save with my version number');
    ok(!(await D(U2, K, r2)).ok, 'nor discard with it');
    eq(await brief(U1, K), { rev: r2, body: '<p>two</p>' }, 'mine is untouched by anything they did');
    eq((await brief(U2, K))?.body, '<p>other person</p>', 'theirs is untouched by their refused tries');
    ok((await D(U1, K, r2)).ok, 'discarding the version you have works');
    eq(await brief(U1, K), null, 'it is gone');
    ok((await D(U1, K, r2)).ok, 'discarding something already gone is simply done');
    const h = await S(U1, K, '<p>late</p>', r2);
    ok(!h.ok && h.code === 'GONE', 'a save from a copy of a discarded draft is refused as "discarded somewhere else"');
    eq(await brief(U1, K), null, '… and does not bring it back');
    eq((await brief(U2, K))?.body, '<p>other person</p>', 'the other person still has theirs');
    const i = await S(U1, K, '<p>fresh</p>', null);
    ok(i.ok && i.rev > r2, 'the name can be used again for a new draft, with a higher version than any before');
  }

  // ═══ 2. Windows that have not been reloaded (they name no version) ═════════════════════════════════════════════════════════
  sect('old windows');
  {
    const K = 'dock:pat@example.test:old';
    const a = await S(U1, K, '<p>old 1</p>', undefined);
    ok(a.ok, 'an old window can still create a draft');
    eq((await stored(U1, K))?.v, null, 'its draft is not stamped');
    const b = await S(U1, K, '<p>old 2</p>', undefined);
    ok(b.ok && b.rev > a.rev, 'and save over its own kind of draft, as before');
    ok((await D(U1, K, undefined)).ok, 'and discard it');
    eq(await brief(U1, K), null, 'gone');
    const c = await S(U1, K, '<p>old 3</p>', undefined);
    const n = await S(U1, K, '<p>new window</p>', c.rev);
    ok(n.ok, 'a reloaded window can take over an old-style draft it has read');
    eq((await stored(U1, K))?.v, 2, 'which stamps it');
    const d = await S(U1, K, '<p>old again</p>', undefined);
    ok(!d.ok && d.code === 'NEWER' && d.sent === false, 'an old window can no longer save over it');
    const e = await D(U1, K, undefined);
    ok(!e.ok && e.code === 'NEWER', 'nor discard it');
    eq(await brief(U1, K), { rev: n.rev, body: '<p>new window</p>' }, 'the reloaded window\'s draft is untouched');
    const K2 = 'dock:pat@example.test:old2';
    const f = await S(U1, K2, '<p>old</p>', undefined);
    const g = await S(U1, K2, '<p>new</p>', f.rev - 1);
    ok(!g.ok && g.code === 'CHANGED', 'a reloaded window with an out-of-date copy cannot save over an old window\'s draft either');
  }

  // ═══ 3. Sending ═══════════════════════════════════════════════════════════════════════════════════════════════════════════
  sect('sending');
  {
    const K = 'dock:pat@example.test:send';
    const r = (await S(U1, K, '<p>send me</p>', null)).rev as number;
    ok((await CL(U1, K, null)).ok && (await CL(U1, null, 5)).ok && (await CL(U1, K, null)).claim === null, 'a send that names no draft is not held up');
    const c1 = await CL(U1, K, r);
    ok(c1.ok && c1.claim && c1.claim.rev === r, 'the version is claimed for sending');
    eq(await marks(U1, K), [`${r}:sending`], 'and marked "being sent"');
    const c2 = await CL(U1, K, r);
    ok(!c2.ok && c2.code === 'DRAFT_SENDING', 'a second send of the same version is refused while the first is on its way');
    const s1 = await S(U1, K, '<p>typed meanwhile</p>', r);
    ok(!s1.ok && s1.code === 'SENDING', 'nothing saves over it while it is on its way');
    const d1 = await D(U1, K, r);
    ok(!d1.ok && d1.code === 'SENDING', 'nothing discards it while it is on its way');
    eq(await brief(U1, K), { rev: r, body: '<p>send me</p>' }, 'the draft is untouched');
    await G.releaseClaim(db, c1.claim);
    eq(await marks(U1, K), [], 'a send that clearly failed hands the version back');
    const s2 = await S(U1, K, '<p>send me, edited</p>', r);
    ok(s2.ok, 'and it can be edited again');
    const r2 = s2.rev as number;
    const c3 = await CL(U1, K, r);
    ok(!c3.ok && c3.code === 'DRAFT_CHANGED' && c3.rev === r2, 'a send of the old version is refused: the draft changed');
    eq(await marks(U1, K), [], '… without leaving a mark behind');
    const c4 = await CL(U1, K, r2);
    ok(c4.ok && c4.claim, 'the current version can be sent');
    await G.finishClaim(db, c4.claim, 'sent');
    eq(await brief(U1, K), null, 'once sent, the draft is gone');
    eq(await marks(U1, K), [`${r2}:sent`], 'and that version is recorded as sent');
    const s3 = await S(U1, K, '<p>stale copy typed in</p>', r2);
    ok(!s3.ok && s3.code === 'SENT' && s3.how === 'sent' && !isNaN(Date.parse(s3.at)), 'a stale copy cannot be saved back: "already sent", with the time');
    const s4 = await S(U1, K, '<p>older stale copy</p>', r);
    ok(!s4.ok && s4.code === 'SENT', 'nor can an even older copy');
    const c5 = await CL(U1, K, r2);
    ok(!c5.ok && c5.code === 'DRAFT_SENT' && /already sent/.test(c5.error), 'it cannot be sent again');
    const c6 = await CL(U1, K, r);
    ok(!c6.ok && c6.code === 'DRAFT_SENT', 'nor can the older copy');
    const s5 = await S(U1, K, '<p>old window copy</p>', undefined);
    ok(!s5.ok && s5.code === 'NEWER' && s5.sent === true, 'a window that was never reloaded cannot bring it back either');
    eq(await brief(U1, K), null, 'no draft came back');
    await G.releaseClaim(db, c4.claim);
    eq(await marks(U1, K), [`${r2}:sent`], 'a "sent" record cannot be handed back');
    await age(U1, K, '25 hours');
    ok((await S(U1, K, '<p>old window, next day</p>', undefined)).ok, 'a day later an old window may use the name again');
    await D(U1, K, undefined);
    // The same name, a new email: the old record must not get in its way.
    await age(U1, K, '1 minute');
    const n1 = await S(U1, K, '<p>next email</p>', null);
    ok(n1.ok && n1.rev > r2, 'the next email of the same name starts as a new draft');
    const n2 = await S(U1, K, '<p>next email, more</p>', n1.rev);
    ok(n2.ok, 'and saves normally');
    const c7 = await CL(U1, K, n2.rev);
    ok(c7.ok && c7.claim, 'and can be sent');
    await G.finishClaim(db, c7.claim, 'scheduled');
    const s6 = await S(U1, K, '<p>x</p>', n2.rev);
    ok(!s6.ok && s6.code === 'SENT' && s6.how === 'scheduled', 'put in Send later counts as sent, and says "scheduled"');
    const c8 = await CL(U1, K, n2.rev);
    ok(!c8.ok && /already scheduled/.test(c8.error), 'the refusal says it was scheduled');
    ok((await D(U1, K, n2.rev)).ok, 'discarding a copy of it is simply done (nothing is stored)');

    // A send that started and never reported back.
    const K2 = 'dock:pat@example.test:send2';
    const q = (await S(U1, K2, '<p>half way</p>', null)).rev as number;
    ok((await CL(U1, K2, q)).ok, 'claimed');
    await age(U1, K2, '3 minutes');
    const u1 = await S(U1, K2, '<p>x</p>', q);
    ok(!u1.ok && u1.code === 'UNKNOWN' && !isNaN(Date.parse(u1.at)), 'a save after a send that never reported back: "may have gone out"');
    const u2 = await CL(U1, K2, q);
    ok(!u2.ok && u2.code === 'DRAFT_UNKNOWN' && /Check your Sent folder/.test(u2.error), 'it is not sent again blindly');
    eq(await brief(U1, K2), { rev: q, body: '<p>half way</p>' }, 'the draft itself is kept');
    ok((await CL(U1, 'dock:nobody:none', 12345)).code === 'DRAFT_GONE', 'a send of a draft that does not exist is refused');

    // The draft was saved again between the claim and the end of the send: the newer text is kept.
    const K3 = 'dock:pat@example.test:send3';
    const w = (await S(U1, K3, '<p>v1</p>', null)).rev as number;
    const cw = await CL(U1, K3, w);
    await admin.query(`update public.crm_email_drafts set body_html = '<p>v2 slipped in</p>' where user_id = $1 and draft_key = $2`, [U1, K3]);
    await G.finishClaim(db, cw.claim, 'sent');
    eq((await brief(U1, K3))?.body, '<p>v2 slipped in</p>', 'text saved after the send began is not thrown away with it');
    eq(await marks(U1, K3), [`${w}:sent`], 'the version that went out is still recorded');

    // Housekeeping only touches this person's old records.
    await admin.query(`insert into public.crm_email_draft_sent (user_id, draft_key, rev, sent_at, how) values ($1, 'old-a', 1, now() - interval '100 days', 'sent'), ($1, 'old-b', 2, now() - interval '80 days', 'sent'), ($2, 'old-a', 3, now() - interval '100 days', 'sent')`, [U1, U2]);
    const K4 = 'dock:pat@example.test:send4';
    const z = (await S(U1, K4, '<p>z</p>', null)).rev as number;
    await G.finishClaim(db, (await CL(U1, K4, z)).claim, 'sent');
    eq([await marks(U1, 'old-a'), await marks(U1, 'old-b'), await marks(U2, 'old-a')], [[], ['2:sent'], ['3:sent']], 'records over 90 days old are cleared for this person only');
    const rm = await G.recentMarks(db, U1);
    ok(rm.some((m: any) => m.draft_key === K4 && m.rev === z && m.how === 'sent') && !rm.some((m: any) => m.draft_key === 'old-b') && rm.filter((m: any) => m.draft_key === K).length === 1, 'the list of recent records: newest per draft, last two weeks, this person');
    ok((await G.recentMarks(db, U2)).length === 0, 'another person sees none of mine');

    // The database cannot be reached: nothing is assumed.
    let threw = 0;
    for (const f of [() => G.saveGuarded(deadDb, U1, K, { subject: '', to_emails: '', more_to: '', cc_emails: '', bcc_emails: '', body_html: 'x', context: {} }, null), () => G.discardGuarded(deadDb, U1, K, 1), () => G.claimForSend(deadDb, U1, K, 1)]) { try { await f(); } catch { threw++; } }
    eq(threw, 3, 'when the database cannot be reached, save, discard and the send claim all fail loudly (so nothing is sent or assumed)');
  }

  // ═══ 4. The same moment ═══════════════════════════════════════════════════════════════════════════════════════════════════
  sect('same moment');
  {
    const tally: Record<string, number> = {};
    const note = (k: string) => { tally[k] = (tally[k] ?? 0) + 1; };
    for (let i = 0; i < 25; i++) {
      const K = `race:${i}`;
      // two creates
      const [a, b] = await Promise.all([S(U1, K, '<p>A</p>', null), S(U1, K, '<p>B</p>', null)]);
      const win = a.ok ? a : b, lose = a.ok ? b : a;
      ok(a.ok !== b.ok && lose.code === 'CHANGED' && lose.draft?.rev === win.rev, `two new drafts of one name at once: exactly one is made (round ${i})`);
      eq(await brief(U1, K), { rev: win.rev, body: a.ok ? '<p>A</p>' : '<p>B</p>' }, 'and it holds the winner\'s text');
      // five saves from the same version
      const five = await Promise.all([1, 2, 3, 4, 5].map(n => S(U1, K, `<p>save ${n}</p>`, win.rev)));
      const won = five.filter(x => x.ok);
      ok(won.length === 1 && five.filter(x => !x.ok).every(x => x.code === 'CHANGED'), `five saves from one version at once: exactly one wins (round ${i})`);
      const cur = await brief(U1, K);
      eq(cur, { rev: won[0]?.rev, body: `<p>save ${five.indexOf(won[0]) + 1}</p>` }, 'and the stored text is the winner\'s, whole');
      const r = cur!.rev;
      // two sends
      const [c1, c2] = await Promise.all([CL(U1, K, r), CL(U1, K, r)]);
      ok(c1.ok !== c2.ok && (c1.ok ? c2 : c1).code === 'DRAFT_SENDING', `two sends of one version at once: exactly one goes (round ${i})`);
      eq(await marks(U1, K), [`${r}:sending`], 'one mark');
      await G.releaseClaim(db, (c1.ok ? c1 : c2).claim);
      // a save and a discard
      const [sv, dc] = await Promise.all([S(U1, K, '<p>kept?</p>', r), D(U1, K, r)]);
      const after = await brief(U1, K);
      ok(sv.ok !== dc.ok && (sv.ok ? dc.code === 'CHANGED' && after?.body === '<p>kept?</p>' : sv.code === 'GONE' && after === null), `a save and a discard at once: exactly one wins and the result matches it (round ${i})`);
      note(sv.ok ? 'save beat discard' : 'discard beat save');
      // a save and a send
      const K2 = `race2:${i}`;
      const r0 = (await S(U1, K2, '<p>to send</p>', null)).rev as number;
      const [s2, c3] = await Promise.all([S(U1, K2, '<p>edited as it went</p>', r0), CL(U1, K2, r0)]);
      ok(s2.ok || c3.ok, 'a save and a send at once: never both refused');
      ok(s2.ok || s2.code === 'SENDING', 'the save is only ever refused because the send got there first');
      ok(c3.ok || c3.code === 'DRAFT_CHANGED', 'the send is only ever refused because the save got there first');
      if (c3.ok) await G.finishClaim(db, c3.claim, 'sent');
      const end = await brief(U1, K2);
      if (s2.ok) eq(end, { rev: s2.rev, body: '<p>edited as it went</p>' }, 'text that was saved is never thrown away by the send');
      else eq(end, null, 'the sent draft is gone');
      eq(await marks(U1, K2), c3.ok ? [`${r0}:sent`] : [], 'the record matches what went out');
      note(s2.ok && c3.ok ? 'save landed during the send' : s2.ok ? 'save beat send' : 'send beat save');
      // an old window and a reloaded one, both allowed on their own
      const K3 = `race3:${i}`;
      const l0 = (await S(U1, K3, '<p>old-style</p>', undefined)).rev as number;
      const [lg, nw] = await Promise.all([S(U1, K3, '<p>old window</p>', undefined), S(U1, K3, '<p>new window</p>', l0)]);
      const e3 = await brief(U1, K3);
      // The old window may win the first write; the reloaded one is then told "changed". It can never be the other way round and lose silently.
      ok((lg.ok && !nw.ok && nw.code === 'CHANGED' && e3?.body === '<p>old window</p>') || (nw.ok && !lg.ok && lg.code === 'NEWER' && e3?.body === '<p>new window</p>') || (lg.ok && nw.ok && e3?.body === '<p>new window</p>' && nw.rev > lg.rev),
        `an old window and a reloaded one at once: the stored text matches whoever was told "saved" last (round ${i}: ${JSON.stringify([lg.ok, nw.ok, e3?.body])})`);
    }
    ok(Object.values(tally).reduce((a, b) => a + b, 0) === 50, 'every round had a clear result');
    console.log(`  same-moment rounds: ${Object.entries(tally).map(([k, v]) => `${k} ×${v}`).join(' · ')}`);
  }

  // The same thing made to happen on purpose: something else lands in the gap between a call's look at the draft and its write.
  sect('in the gap');
  {
    const once = (when: (op: string, table: string) => boolean, then: () => Promise<unknown>) => { let done = false; return makeDb(pool, async (op, table) => { if (!done && when(op, table)) { done = true; await then(); } }); };
    const C = (body: string) => ({ subject: 'Lease terms', to_emails: 'pat@example.test', more_to: '', cc_emails: '', bcc_emails: '', body_html: body, context: { kind: 'dock' } });
    const on = (op: string, table: string) => (o: string, t: string) => o === op && t === table;
    const start = async (k: string, legacy = false) => (await S(U1, k, '<p>v1</p>', legacy ? undefined : null)).rev as number;
    let K = 'gap:save-save', r = await start(K);
    const a = await G.saveGuarded(once(on('update', 'crm_email_drafts'), () => S(U1, K, '<p>the other window</p>', r)), U1, K, C('<p>mine</p>'), r);
    ok(!a.ok && a.code === 'CHANGED' && a.draft?.body_html === '<p>the other window</p>', 'another save lands just before mine is written: mine is refused and shown theirs');
    eq((await brief(U1, K))?.body, '<p>the other window</p>', 'theirs is what is stored');
    K = 'gap:create-create';
    const b = await G.saveGuarded(once(on('insert', 'crm_email_drafts'), () => S(U1, 'gap:create-create', '<p>first</p>', null)), U1, K, C('<p>second</p>'), null);
    ok(!b.ok && b.code === 'CHANGED' && b.draft?.body_html === '<p>first</p>', 'another new draft of the same name lands just before mine: mine is refused, not written over it');
    K = 'gap:save-discard'; r = await start(K);
    const c = await G.saveGuarded(once(on('update', 'crm_email_drafts'), () => D(U1, 'gap:save-discard', r)), U1, K, C('<p>mine</p>'), r);
    ok(!c.ok && c.code === 'GONE' && (await brief(U1, K)) === null, 'a discard lands just before my save is written: mine is refused and does not bring the draft back');
    K = 'gap:discard-save'; r = await start(K);
    const d = await G.discardGuarded(once(on('delete', 'crm_email_drafts'), () => S(U1, 'gap:discard-save', '<p>saved meanwhile</p>', r)), U1, K, r);
    ok(!d.ok && d.code === 'CHANGED' && d.draft?.body_html === '<p>saved meanwhile</p>' && (await brief(U1, K))?.body === '<p>saved meanwhile</p>', 'a save lands just before my discard: the newer text is kept and shown');
    K = 'gap:send-save'; r = await start(K);
    const e = await G.claimForSend(once(on('insert', 'crm_email_draft_sent'), () => S(U1, 'gap:send-save', '<p>edited</p>', r)), U1, K, r);
    ok(!e.ok && e.code === 'DRAFT_CHANGED', 'a save lands just before a send is marked: the send is refused (it would have sent the old text)');
    eq([await marks(U1, K), (await brief(U1, K))?.body], [[], '<p>edited</p>'], 'no mark is left behind and the edit is kept');
    K = 'gap:send-discard'; r = await start(K);
    const f = await G.claimForSend(once(on('insert', 'crm_email_draft_sent'), () => D(U1, 'gap:send-discard', r)), U1, K, r);
    ok(!f.ok && f.code === 'DRAFT_GONE' && (await marks(U1, K)).length === 0, 'a discard lands just before a send is marked: the send is refused and leaves no mark');
    K = 'gap:send-send'; r = await start(K);
    const g = await G.claimForSend(once(on('insert', 'crm_email_draft_sent'), () => CL(U1, 'gap:send-send', r)), U1, K, r);
    ok(!g.ok && g.code === 'DRAFT_SENDING', 'another send of it is marked just before mine: mine is refused');
    eq(await marks(U1, K), [`${r}:sending`], 'exactly one send holds it');
    K = 'gap:old-new'; r = await start(K, true);
    const h = await G.saveGuarded(once(on('update', 'crm_email_drafts'), () => S(U1, 'gap:old-new', '<p>reloaded window</p>', r)), U1, K, C('<p>old window</p>'), undefined);
    ok(!h.ok && h.code === 'NEWER' && (await brief(U1, K))?.body === '<p>reloaded window</p>', 'a reloaded window saves just before an old window\'s save is written: the old window is refused');
  }

  // ═══ 5. The API route ═════════════════════════════════════════════════════════════════════════════════════════════════════
  sect('route');
  {
    const call = async (user: string | null, method: string, q: string, body?: unknown) => {
      const r = await server.route[method](new NextRequest('http://crm.test/api/crm/email-drafts' + q, { method, headers: { 'Content-Type': 'application/json', ...(user ? { Authorization: `Bearer ${user}` } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }));
      return { status: r.status as number, json: await r.json().catch(() => ({})) as any, cache: r.headers.get('cache-control') as string | null };
    };
    const K = 'dock:pat@example.test:route';
    const put = (user: string | null, base: unknown, body: string, extra: Record<string, unknown> = {}) =>
      call(user, 'PUT', '', { draft_key: K, subject: 'Hello', to: 'pat@example.test', more_to: '', cc: '', bcc: '', body_html: body, context: { kind: 'dock' }, ...(base === 'absent' ? {} : { base }), ...extra });
    eq((await put(null, null, 'x')).status, 401, 'not signed in: refused');
    eq((await call(U1, 'PUT', '', { subject: 'no key' })).status, 400, 'no draft name: refused');
    for (const bad of ['abc', -1, 1.5, 0, {}, [1], true]) eq((await put(U1, bad, 'x')).status, 400, `a version of ${JSON.stringify(bad)} is refused, not guessed at`);
    eq(await brief(U1, K), null, 'none of those wrote anything');
    const a = await put(U1, null, '<p>one</p>');
    ok(a.status === 200 && a.json.ok === true && typeof a.json.rev === 'number' && typeof a.json.updated_at === 'string', 'a new draft: 200 with its version');
    const b = await put(U1, String(a.json.rev), '<p>two</p>');
    ok(b.status === 200 && b.json.rev > a.json.rev, 'the version may arrive as text (a web address can only carry text)');
    const c = await put(U1, a.json.rev, '<p>three</p>');
    ok(c.status === 409 && c.json.ok === false && c.json.code === 'CHANGED' && c.json.draft?.rev === b.json.rev && c.json.draft?.body_html === '<p>two</p>' && !('setup_needed' in c.json), 'a stale save: 409, "changed", with the stored draft');
    const d = await put(U1, 'absent', '<p>old window</p>');
    ok(d.status === 409 && d.json.ok === false && d.json.code === 'NEWER' && !('setup_needed' in d.json), 'an old window: 409, and never told "the table is missing" (it would then stop saving anywhere)');
    const one = await call(U1, 'GET', `?key=${encodeURIComponent(K)}`);
    ok(one.status === 200 && one.json.draft?.rev === b.json.rev && one.json.mark === null && /no-store/.test(one.cache ?? ''), 'reading one draft: the stored version, never from a cache');
    eq((await call(U2, 'GET', `?key=${encodeURIComponent(K)}`)).json, { draft: null, mark: null }, 'another person reading my draft by name gets nothing');
    const all = await call(U1, 'GET', '');
    const mine = (all.json.drafts ?? []).find((x: any) => x.draft_key === K);
    ok(all.status === 200 && mine && mine.rev === b.json.rev && Array.isArray(all.json.sent) && /no-store/.test(all.cache ?? ''), 'the list carries each draft\'s version and the recent sent records');
    ok(all.json.sent.every((m: any) => typeof m.rev === 'number' && typeof m.sent_at === 'string') && all.json.sent.length > 0, 'the sent records are well formed');
    ok(!(await call(U2, 'GET', '')).json.drafts.some((x: any) => x.body_html === '<p>two</p>'), 'another person\'s list has none of mine');
    eq((await call(null, 'GET', '')).status, 401, 'the list needs a sign-in');
    eq((await call(null, 'GET', `?key=${encodeURIComponent(K)}`)).status, 401, 'so does reading one draft');
    const long = await put(U1, b.json.rev, '<p>long subject</p>', { subject: 'S'.repeat(900) });
    eq(((await stored(U1, K))?.text.subject ?? '').length, 500, 'an over-long subject is cut to the limit, as before');
    const del = (user: string | null, q: string) => call(user, 'DELETE', `?key=${encodeURIComponent(K)}${q}`);
    eq((await del(null, '')).status, 401, 'discard needs a sign-in');
    eq((await call(U1, 'DELETE', '')).status, 400, 'discard needs a name');
    eq((await del(U1, '&base=zz')).status, 400, 'discard with a nonsense version is refused');
    const e = await del(U1, `&base=${a.json.rev}`);
    ok(e.status === 409 && e.json.code === 'CHANGED' && e.json.draft?.rev === long.json.rev, 'discard of an old version: 409, and the newer draft comes back in the answer');
    ok((await del(U1, '&base=null')).status === 409 && (await del(U1, '&base=')).status === 409, 'discard that names "no version": refused while a draft is stored');
    eq((await del(U1, '')).json.code, 'NEWER', 'discard from an old window: refused');
    eq((await del(U2, `&base=${long.json.rev}`)).status, 200, 'another person "discarding" it changes nothing of mine …');
    ok((await brief(U1, K))?.rev === long.json.rev, '… it is still stored');
    eq((await del(U1, `&base=${long.json.rev}`)).status, 200, 'discard of the version you have: done');
    eq(await brief(U1, K), null, 'gone');
    (globalThis as any).__draftFlowDb = () => deadDb;
    eq([(await put(U1, null, 'x')).status, (await del(U1, '&base=1')).status, (await call(U1, 'GET', `?key=${K}`)).status, (await call(U1, 'GET', '')).status], [500, 500, 500, 500], 'the database cannot be reached: an error every time, never "saved"');
    (globalThis as any).__draftFlowDb = () => db;
  }

  // ═══ 6. The browser store: two devices and two tabs ═══════════════════════════════════════════════════════════════════════
  const mk = (key: string, body: string, extra: Record<string, unknown> = {}) => ({ key, subject: 'Lease terms', to: 'pat@example.test', moreTo: '', cc: '', bcc: '', bodyHtml: body, context: { kind: 'dock' as const }, ...extra });
  const same = (a: DraftText, b: DraftText) => server.rules.sameDraftText(a, b);
  /** An email window, reduced to what it does with its draft (the same steps EmailComposer.tsx takes, without the screen). */
  class Win {
    base: number | null; hold: any = null; dead = false; body: string; inStep: string | null; id = randomUUID().slice(0, 8); private release: () => void;
    constructor(public tab: Tab, public key: string) {
      this.base = tab.s.draftRev(key);
      const d = tab.s.getDraft(key);
      this.body = d?.bodyHtml ?? ''; this.inStep = d && !tab.s.draftUnsynced(key) ? this.body : null;
      this.release = tab.s.holdDraftOpen(key);
    }
    type(body: string) { this.body = body; return this; }
    async save(): Promise<string> {
      if (this.hold || this.dead) return 'on hold';
      if (this.body === this.inStep) return 'nothing to save';
      const sent = this.body;
      this.tab.s.writeLocalDraft(mk(this.key, this.body), { base: this.base });
      const r = await this.tab.s.pushDraft(this.key, { base: this.base, by: this.id });
      if (r.ok) { this.base = r.rev; this.inStep = sent; return 'saved'; }
      if ('hold' in r) { this.hold = r.hold; return `hold:${r.hold.kind}`; }
      return 'on this device';
    }
    /** What the window does when it opens, comes to the front, or hears that another window saved. */
    async fresh(): Promise<string> {
      await this.tab.s.draftSettled(this.key);
      const f = await this.tab.s.fetchDraft(this.key);
      if (!f) return 'no answer';
      if (f.row) {
        if (this.base !== null && f.row.rev === this.base) return 'same';
        if (this.hold) return 'on hold';
        if (f.row.draft.bodyHtml === this.body) { this.base = f.row.rev; this.tab.s.takeServerDraft(this.key, f.row); this.inStep = this.body; return 'same words'; }
        if (this.inStep !== null ? this.body === this.inStep : !this.body) { this.load(f.row); return 'loaded'; }
        this.hold = { kind: 'changed', rev: f.row.rev, at: f.row.updatedAt }; return 'hold:changed';
      }
      if (this.base === null) return 'not saved yet';
      const m = f.mark && f.mark.rev >= this.base ? f.mark : null;
      if (m && m.how === 'sending' && Clock.now() - Date.parse(m.sent_at) < server.rules.SENDING_FRESH_MS) return 'being sent';
      this.hold = m ? { kind: m.how === 'sending' ? 'unknown' : 'sent', at: Date.parse(m.sent_at), how: m.how } : { kind: 'gone' };
      return `hold:${this.hold.kind}`;
    }
    private load(row: any) { this.body = row.draft.bodyHtml; this.tab.s.takeServerDraft(this.key, row); this.base = row.rev; this.inStep = this.body; this.hold = null; }
    async answer(which: 'theirs' | 'mine'): Promise<string> {
      const f = await this.tab.s.fetchDraft(this.key);
      if (!f) return 'no answer';
      if (!f.row) { const m = f.mark && (this.base === null || f.mark.rev >= this.base) ? f.mark : null; this.hold = m ? { kind: 'sent', at: Date.parse(m.sent_at), how: m.how } : { kind: 'gone' }; return `hold:${this.hold.kind}`; }
      if (which === 'theirs') { this.load(f.row); return 'loaded'; }
      this.base = f.row.rev; this.inStep = null; this.hold = null;
      return this.save();
    }
    keepAsNew() { this.base = null; this.inStep = null; this.hold = null; return this.save(); }
    dropCopy() { this.dead = true; this.tab.s.dropLocalDraft(this.key); this.hold = null; this.close(); }
    async discard() { this.tab.s.deleteDraft(this.key, { base: this.base, by: this.id }); this.base = null; this.inStep = null; await this.tab.s.draftSettled(this.key); }
    /** Press Send: the server claims this version, the email goes, the claim is settled, and the window clears its draft. */
    async send(how: 'sent' | 'scheduled' = 'sent'): Promise<string> {
      if (this.hold) return 'on hold';
      await this.tab.s.draftSettled(this.key);
      const c = await CL(this.tab.s === null ? '' : U1, this.key, this.base);
      if (!c.ok) { this.hold = c.code === 'DRAFT_CHANGED' ? { kind: 'changed', rev: c.rev, at: 0 } : c.code === 'DRAFT_SENT' ? { kind: 'sent', at: Date.parse(c.at), how: c.how } : c.code === 'DRAFT_UNKNOWN' ? { kind: 'unknown', at: 0 } : c.code === 'DRAFT_GONE' ? { kind: 'gone' } : null; return c.code; }
      if (c.claim) await G.finishClaim(db, c.claim, how);
      this.tab.s.deleteDraft(this.key, { base: this.base, by: this.id, reason: 'sent' }); this.base = null; this.inStep = null;
      await this.tab.s.draftSettled(this.key);
      return 'sent';
    }
    close() { this.release(); }
  }

  sect('two devices');
  {
    const K = 'dock:pat@example.test:devices';
    const X = makeBrowser(U1), Y = makeBrowser(U1);
    const A = X.tab(), B = X.tab(), P = Y.tab();
    const wa = new Win(A, K);
    eq(await wa.type('<p>a</p>').save(), 'saved', 'the desk window saves a new draft');
    const r1 = wa.base!;
    ok(A.s.draftRev(K) === r1 && !A.s.draftUnsynced(K) && A.s.draftHold(K) === null, 'the browser remembers the version and that nothing is unsaved');
    eq((await brief(U1, K))?.body, '<p>a</p>', 'the server has it');
    eq(await wa.save(), 'nothing to save', 'an unchanged window saves nothing (no new version from opening and closing)');
    await tick();
    ok(B.events.some(e => e.t === 'saved' && e.key === K && e.rev === r1 && e.by === wa.id), 'the other tab of the same browser is told it was saved, and by which window');
    ok(B.changes > 0, 'and its Drafts list is told to refresh');
    ok(X.list('crm_email_drafts_synced_v2').includes(K), 'the list old tabs read is kept up to date');

    // More is typed while a save is still on its way.
    let g = gate(); X.gate = g.p;
    A.s.writeLocalDraft(mk(K, '<p>b</p>')); const p0 = A.s.pushDraft(K);
    await tick();
    A.s.writeLocalDraft(mk(K, '<p>b and more</p>'));
    g.open(); X.gate = null;
    const q0 = await p0;
    ok(q0.ok && (await brief(U1, K))?.body === '<p>b</p>' && A.s.draftUnsynced(K), 'a save lands after more was typed: what was typed since still counts as unsaved');
    // Two saves, the second asked for while the first is still on its way.
    g = gate(); X.gate = g.p;
    const p1 = A.s.pushDraft(K);
    await tick();
    A.s.writeLocalDraft(mk(K, '<p>c</p>')); const p2 = A.s.pushDraft(K);
    g.open(); X.gate = null;
    const [q1, q2] = await Promise.all([p1, p2]);
    ok(q1.ok && q2.ok && q2.rev > q1.rev && q1.rev > q0.rev, 'both saves land, the second naming the version the first one made');
    eq((await brief(U1, K)), { rev: q2.rev, body: '<p>c</p>' }, 'the server ends on the last text');
    ok(!A.s.draftUnsynced(K) && A.s.draftHold(K) === null, 'nothing unsaved, no question raised');
    // Typed while a background sync is waiting for the server's list.
    g = gate(); X.gate = g.p;
    const sy = A.s.syncDrafts(); await tick(); await tick();
    A.s.writeLocalDraft(mk(K, '<p>typed while the sync was asking</p>'));
    g.open(); X.gate = null; await sy;
    ok(A.s.getDraft(K)?.bodyHtml === '<p>typed while the sync was asking</p>' && A.s.draftUnsynced(K), 'text typed while a sync waits for the server is not overwritten by what the sync read earlier');
    A.s.writeLocalDraft(mk(K, '<p>c</p>')); ok((await A.s.pushDraft(K)).ok, 'saved again');
    const q3 = A.s.draftRev(K);
    // Two writes in the very same millisecond are still told apart.
    frozen = Date.now() + skew;
    A.s.writeLocalDraft(mk(K, '<p>c.</p>')); const qf = await A.s.pushDraft(K);
    A.s.writeLocalDraft(mk(K, '<p>c</p>'));
    ok(qf.ok && A.s.draftUnsynced(K), 'a write in the same millisecond as the one just saved still counts as unsaved');
    frozen = null;
    const q4 = await A.s.pushDraft(K);
    ok(q4.ok && q4.rev > q3, 'and saves');
    wa.close();

    // The phone.
    await P.s.syncDrafts();
    const pd = P.s.getDraft(K);
    ok(pd && pd.bodyHtml === '<p>c</p>' && P.s.draftRev(K) === q4.rev && !P.s.draftUnsynced(K), 'the phone picks the draft up, with its version');
    ok(pd && !('v' in pd.context), 'the server\'s own stamp is not shown as part of the draft');
    const wp = new Win(P, K);
    eq(await wp.type('<p>d from the phone</p>').save(), 'saved', 'the phone saves an edit');
    await A.s.syncDrafts();
    ok(A.s.getDraft(K)?.bodyHtml === '<p>d from the phone</p>' && A.s.draftRev(K) === wp.base && !A.s.draftUnsynced(K), 'the desk, with nothing unsaved, simply follows');

    // Both changed it.
    const wa2 = new Win(A, K);
    X.offline = true;
    eq(await wa2.type('<p>desk edit, offline</p>').save(), 'on this device', 'offline: the desk edit is kept on the device');
    ok(A.s.draftUnsynced(K), 'and counts as unsaved');
    eq(await wp.type('<p>phone edit</p>').save(), 'saved', 'meanwhile the phone saves its own edit');
    X.offline = false;
    eq(await wa2.save(), 'hold:changed', 'back online, the desk save is refused: changed somewhere else');
    ok(wa2.hold.rev === wp.base && Math.abs(wa2.hold.at - Date.now()) < 60_000, 'the note knows which version and when');
    eq((await brief(U1, K))?.body, '<p>phone edit</p>', 'the phone\'s text was not overwritten');
    eq(A.s.getDraft(K)?.bodyHtml, '<p>desk edit, offline</p>', 'the desk\'s text was not dropped');
    eq(B.s.draftHold(K)?.kind, 'changed', 'the Drafts list (any tab of this browser) can show the note');
    const n0 = X.calls.length;
    eq(await wa2.type('<p>desk edit, more</p>').save(), 'on hold', 'while the question is open, nothing is saved from this window');
    eq(X.calls.length, n0, '… not even asked of the server');
    skew += 20_000; await A.s.syncDrafts();
    eq([A.s.getDraft(K)?.bodyHtml, (await brief(U1, K))?.body, A.s.draftHold(K)?.kind], ['<p>desk edit, offline</p>', '<p>phone edit</p>', 'changed'], 'a background sync changes neither side and keeps the note');
    eq(await wa2.answer('mine'), 'saved', '"Keep mine" saves the desk text over the version that was shown');
    eq((await brief(U1, K)), { rev: wa2.base, body: '<p>desk edit, more</p>' }, 'the server now has it');
    ok(A.s.draftHold(K) === null && !A.s.draftUnsynced(K), 'the note is gone');
    eq(await wp.fresh(), 'loaded', 'the phone window, with nothing unsaved, shows the newer version when it comes to the front');
    eq([wp.body, wp.base], ['<p>desk edit, more</p>', wa2.base], 'and is on that version');

    X.offline = true; await wa2.type('<p>desk 2</p>').save(); X.offline = false;
    await wp.type('<p>phone 2</p>').save();
    eq(await wa2.save(), 'hold:changed', 'both changed it again');
    const before = await brief(U1, K);
    eq(await wa2.answer('theirs'), 'loaded', '"Load that version" takes the phone\'s text');
    eq([wa2.body, A.s.getDraft(K)?.bodyHtml, A.s.draftHold(K), A.s.draftUnsynced(K)], ['<p>phone 2</p>', '<p>phone 2</p>', null, false], 'the window and the browser both hold it, nothing unsaved');
    eq(await brief(U1, K), before, 'and nothing was written to the server');

    // The same words arriving by another road is not a clash.
    X.offline = true; await wa2.type('<p>same words</p>').save(); X.offline = false;
    await wp.type('<p>same words</p>').save();
    eq(await wa2.save(), 'saved', 'the same words saved from both sides: no question');
    eq([wa2.base, (await brief(U1, K))?.rev], [wp.base, wp.base], 'the desk just adopts the stored version; no new version is made');
    // … but the same words with a different attachment is a real difference.
    X.offline = true; A.s.writeLocalDraft(mk(K, '<p>same words</p>', { context: { kind: 'dock', files: [{ kind: 'deal', id: 'f1', name: 'a.pdf', size: 1, type: 'application/pdf' }] } })); X.offline = false;
    await wp.type('<p>same words.</p>').save(); await wp.type('<p>same words</p>').save();
    const fp = await A.s.pushDraft(K);
    ok(!fp.ok && fp.hold?.kind === 'changed', 'the same words but a different attached document is asked about, not silently dropped');
    A.s.takeServerDraft(K, (await A.s.fetchDraft(K)).row); wa2.base = A.s.draftRev(K); wa2.inStep = wa2.body = '<p>same words</p>';

    // Sent from the phone while the desk still has a copy.
    eq(await wp.send(), 'sent', 'the phone sends it');
    eq(await brief(U1, K), null, 'the draft is gone from the server');
    await tick();
    eq(await wa2.fresh(), 'hold:sent', 'the desk window finds out when it comes to the front: already sent');
    ok(wa2.hold.how === 'sent' && Math.abs(wa2.hold.at - Date.now()) < 60_000, 'with the time it went');
    eq(await wa2.type('<p>typed into the stale copy</p>').save(), 'on hold', 'typing in the stale copy saves nothing');
    eq(await wa2.send(), 'on hold', 'and its Send does nothing');
    // A window that never checked (another tab) types and saves: the server stops it.
    const wb = new Win(B, K);
    eq(await wb.type('<p>typed in a tab that did not know</p>').save(), 'hold:sent', 'a tab that did not know is told by the server when it saves: already sent');
    eq(await brief(U1, K), null, 'the sent draft did not come back');
    skew += 20_000; await B.s.syncDrafts();
    eq([B.s.getDraft(K)?.bodyHtml, B.s.draftHold(K)?.kind, await brief(U1, K)], ['<p>typed in a tab that did not know</p>', 'sent', null], 'a sync keeps the typed text on the device, keeps the note, and still brings nothing back');
    const rawSend = await CL(U1, K, wb.base);
    ok(!rawSend.ok && rawSend.code === 'DRAFT_SENT', 'pressing Send on that copy is refused by the server');
    const n1 = X.calls.length;
    wb.dropCopy();
    ok(B.s.getDraft(K) === null && B.s.draftHold(K) === null && X.calls.length === n1, '"Discard this copy" forgets it on this device and asks the server for nothing');
    wa2.close();
  }

  sect('sent / discarded elsewhere');
  {
    const X = makeBrowser(U1), Y = makeBrowser(U1); const A = X.tab(), P = Y.tab();
    // Keep as a new draft.
    const K = 'dock:pat@example.test:keep';
    const wa = new Win(A, K); await wa.type('<p>v1</p>').save();
    await P.s.syncDrafts(); const wp = new Win(P, K);
    eq(await wa.send(), 'sent', 'sent from the desk');
    eq(await wp.type('<p>v1 plus a late thought</p>').save(), 'hold:sent', 'the phone copy, edited afterwards: already sent');
    eq(await wp.keepAsNew(), 'saved', '"Keep as a new draft" makes a new draft of it');
    eq((await brief(U1, K)), { rev: wp.base, body: '<p>v1 plus a late thought</p>' }, 'stored under a new version');
    eq(await wp.send(), 'sent', 'and that new draft can be sent in its own right');
    eq((await marks(U1, K)).length, 2, 'two emails, two records');
    wp.close(); wa.close();

    // Discarded elsewhere: a clean copy goes away, an edited one asks.
    const K2 = 'dock:pat@example.test:gone', K3 = 'dock:pat@example.test:gone-clean';
    const a2 = new Win(A, K2), a3 = new Win(A, K3); await a2.type('<p>to discard</p>').save(); await a3.type('<p>to discard too</p>').save();
    await P.s.syncDrafts(); const p2 = new Win(P, K2);
    await a2.discard(); await a3.discard();
    eq([await brief(U1, K2), await brief(U1, K3), await marks(U1, K2)], [null, null, []], 'the desk discards both: gone from the server, nothing recorded as sent');
    ok(!X.list('crm_email_drafts_pending_delete_v2').includes(K2), 'the discard is not left waiting once the server has answered');
    eq(await p2.type('<p>edited on the phone after</p>').save(), 'hold:gone', 'the phone copy that was edited: "discarded somewhere else", not "sent"');
    skew += 20_000; await P.s.syncDrafts();
    eq([P.s.getDraft(K2)?.bodyHtml, P.s.draftHold(K2)?.kind, P.s.getDraft(K3)], ['<p>edited on the phone after</p>', 'gone', null], 'a sync keeps the edited copy with its note, and quietly removes the untouched one');
    eq(await brief(U1, K2), null, 'nothing was brought back');
    eq(await p2.keepAsNew(), 'saved', 'it can be kept as a new draft');
    p2.close(); a2.close(); a3.close();

    // A discard of an older version leaves the newer one.
    const K4 = 'dock:pat@example.test:late-discard';
    const a4 = new Win(A, K4); await a4.type('<p>first</p>').save(); a4.close();
    await P.s.syncDrafts(); const p4 = new Win(P, K4); await p4.type('<p>phone made it better</p>').save();
    A.s.deleteDraft(K4); await A.s.draftSettled(K4);
    eq((await brief(U1, K4))?.body, '<p>phone made it better</p>', 'the desk discards its out-of-date copy: the newer version stays on the server');
    ok(A.s.getDraft(K4) === null && !X.list('crm_email_drafts_pending_delete_v2').includes(K4), 'the desk copy is gone and the discard is not retried');
    await A.s.syncDrafts();
    eq(A.s.getDraft(K4)?.bodyHtml, '<p>phone made it better</p>', 'and the newer version shows up on the desk at the next sync');
    p4.close();

    // A discard made offline is retried, not undone.
    const K5 = 'dock:pat@example.test:offline-discard';
    const a5 = new Win(A, K5); await a5.type('<p>discard me offline</p>').save(); a5.close();
    X.offline = true;
    A.s.deleteDraft(K5); await A.s.draftSettled(K5);
    await A.s.syncDrafts();
    A.s.dropLocalDraft(K5);   // "forget this device's copy" (there is none left) must not cancel the discard that is still waiting
    ok(A.s.getDraft(K5) === null && (await brief(U1, K5)) !== null && X.meta(K5)?.del === true, 'offline: gone here, still on the server, remembered as waiting');
    X.offline = false;
    await A.s.syncDrafts();
    eq([await brief(U1, K5), A.s.getDraft(K5), X.meta(K5)], [null, null, null], 'back online: the discard goes through and the draft does not come back');
    await A.s.syncDrafts();
    eq(A.s.getDraft(K5), null, 'nor at the sync after');

    // A discard the server could not take (it fell over) while the list still loads: the draft must not reappear here.
    const K5b = 'dock:pat@example.test:discard-fails';
    const a5b = new Win(A, K5b); await a5b.type('<p>discard me, server down</p>').save(); a5b.close();
    X.failDiscards = true;
    A.s.deleteDraft(K5b); await A.s.draftSettled(K5b);
    await A.s.syncDrafts();
    ok(A.s.getDraft(K5b) === null && X.meta(K5b)?.del === true && (await brief(U1, K5b)) !== null, 'the discard failed on the server: the draft does not come back on this device, and the discard is still waiting');
    X.failDiscards = false;
    await A.s.syncDrafts();
    eq([await brief(U1, K5b), A.s.getDraft(K5b)], [null, null], 'once the server takes it, it is gone on both sides');

    // Sent, and the next email of the same name is started before the first one's clean-up arrives.
    const K6 = 'dock:pat@example.test:same-name';
    const a6 = new Win(A, K6); await a6.type('<p>email one</p>').save();
    const r6 = a6.base!;
    await G.finishClaim(db, (await CL(U1, K6, r6)).claim, 'sent');
    const g = gate(); X.gate = g.p;
    A.s.deleteDraft(K6, { base: r6, reason: 'sent' });           // the window clears its draft; the request is held up on the way
    const p6 = new Win(P, K6); eq(await p6.type('<p>email two, same name</p>').save(), 'saved', 'the next email of the same name is started on the phone');
    g.open(); X.gate = null; await A.s.draftSettled(K6);
    eq((await brief(U1, K6)), { rev: p6.base, body: '<p>email two, same name</p>' }, 'the late clean-up of email one does not remove email two');
    a6.close(); p6.close();

    // The sync only sends up text that has sat for a while, and never a draft with a window open on it.
    const K7 = 'dock:pat@example.test:quiet', K8 = 'dock:pat@example.test:open';
    X.offline = true; A.s.writeLocalDraft(mk(K7, '<p>typed offline</p>')); A.s.writeLocalDraft(mk(K8, '<p>window open</p>')); X.offline = false;
    const open8 = A.s.holdDraftOpen(K8);
    await A.s.syncDrafts();
    eq([await brief(U1, K7), await brief(U1, K8)], [null, null], 'text typed a moment ago is left for its own window to save');
    skew += 16_000; await A.s.syncDrafts();
    eq([(await brief(U1, K7))?.body, await brief(U1, K8)], ['<p>typed offline</p>', null], 'after 15 quiet seconds the sync sends it up; the one with a window open is still left alone');
    ok(A.s.draftRev(K7) === (await brief(U1, K7))?.rev && !A.s.draftUnsynced(K7), 'and remembers the version it made');
    open8(); await A.s.syncDrafts();
    eq((await brief(U1, K8))?.body, '<p>window open</p>', 'once its window is closed the sync sends that one too');

    // Being sent right now.
    const K9 = 'dock:pat@example.test:on-its-way';
    const a9 = new Win(A, K9); await a9.type('<p>going</p>').save();
    await P.s.syncDrafts(); const p9 = new Win(P, K9);
    const claim = await CL(U1, K9, a9.base);
    await P.s.syncDrafts();
    eq(P.s.getDraft(K9)?.bodyHtml, '<p>going</p>', 'while it is on its way the phone copy is left alone');
    eq(await p9.fresh(), 'same', 'the phone window sees nothing to ask yet');
    eq(await p9.type('<p>going, edited</p>').save(), 'on this device', 'an edit made during the send is kept on the device, not saved over the email on its way');
    eq(P.s.draftHold(K9), null, 'no question yet: the send has not finished');
    await G.finishClaim(db, claim.claim, 'sent');
    eq(await p9.save(), 'hold:sent', 'once it has gone, the edited copy is told: already sent');
    a9.close(); p9.close();
    const K10 = 'dock:pat@example.test:died';
    const a10 = new Win(A, K10); await a10.type('<p>send dies half way</p>').save();
    await CL(U1, K10, a10.base); await age(U1, K10, '5 minutes');
    eq(await a10.type('<p>send dies half way!</p>').save(), 'hold:unknown', 'a send that never reported back: the copy is told it may have gone out');
    eq(await a10.send(), 'on hold', 'and is not sent again blindly');
    a10.close();
  }

  sect('trouble');
  {
    const X = makeBrowser(U1); const A = X.tab();
    const K = 'dock:pat@example.test:trouble';
    A.s.writeLocalDraft(mk(K, '<p>keep me</p>'));
    X.offline = true;
    eq(await A.s.pushDraft(K), { ok: false, retry: true }, 'offline: "try again later"');
    X.offline = false; X.canned = { status: 500, body: { error: 'boom' } };
    eq(await A.s.pushDraft(K), { ok: false, retry: true }, 'the server falls over: the same');
    X.canned = { status: 401, body: { error: 'Unauthorized' } };
    eq(await A.s.pushDraft(K), { ok: false, retry: true }, 'signed out: the same');
    X.canned = { status: 409, body: { ok: false, code: 'SENDING' } };
    eq(await A.s.pushDraft(K), { ok: false, retry: true }, 'being sent from another window: the same, with no question raised');
    X.canned = { status: 409, body: { ok: false, code: 'NEWER' } };
    eq(await A.s.pushDraft(K), { ok: false, retry: true }, 'an answer it does not know: the same');
    X.canned = null;
    eq([A.s.getDraft(K)?.bodyHtml, A.s.draftUnsynced(K), A.s.draftHold(K), await brief(U1, K)], ['<p>keep me</p>', true, null, null], 'through all of it the text stays on the device, marked unsaved');
    eq(await A.s.fetchDraft(K), { row: null, mark: null }, 'asking for a draft that is not stored');
    X.offline = true; eq(await A.s.fetchDraft(K), null, 'asking while offline gives "no answer", never "it is gone"'); X.offline = false;
    (globalThis as any).__draftFlowDb = () => deadDb;
    eq(await A.s.fetchDraft(K), null, 'asking while the database is down: also "no answer"');
    eq(await A.s.pushDraft(K), { ok: false, retry: true }, 'saving while the database is down: kept on the device');
    await A.s.syncDrafts();
    (globalThis as any).__draftFlowDb = () => db;
    eq(A.s.getDraft(K)?.bodyHtml, '<p>keep me</p>', 'a sync while the database is down drops nothing');
    ok((await A.s.pushDraft(K)).ok, 'and when things are back, it saves');
    const signedOut = makeBrowser(U1).tab('');
    signedOut.s.writeLocalDraft(mk(K, '<p>signed out</p>'));
    eq(await signedOut.s.fetchDraft(K), null, 'a tab with no sign-in does not ask');
    await signedOut.s.syncDrafts();
    eq(signedOut.s.getDraft(K)?.bodyHtml, '<p>signed out</p>', 'and its sync touches nothing');
    // The table missing entirely (a brand-new install): drafts stay on the device, as before.
    const Z = makeBrowser(U1); const T = Z.tab();
    Z.canned = { status: 200, body: { ok: false, setup_needed: true } };
    T.s.writeLocalDraft(mk(K, '<p>no table</p>'));
    eq(await T.s.pushDraft(K), { ok: false, retry: true }, 'no drafts table: kept on the device');
    const n = Z.calls.length; await T.s.pushDraft(K);
    eq(Z.calls.length, n, 'and the server is not asked again and again');
  }

  sect('first run after the update');
  {
    // What a browser holds from before the guard: drafts and the old "has been on the server" list, no versions.
    const old = (key: string, body: string, at: number) => ({ key, subject: 'Lease terms', to: 'pat@example.test', moreTo: '', cc: '', bcc: '', bodyHtml: body, context: { kind: 'dock' }, updatedAt: at });
    const now = Date.now() + skew;
    const kNewer = 'm:server-newer', kMine = 'm:mine-newer', kGone = 'm:removed-elsewhere', kNever = 'm:never-synced', kSame = 'm:same';
    for (const k of [kNewer, kMine, kSame]) await S(U1, k, k === kSame ? '<p>same</p>' : '<p>server text</p>', undefined);
    const X = makeBrowser(U1, {
      crm_email_drafts_v2: { [kNewer]: old(kNewer, '<p>older local</p>', now - 3_600_000), [kMine]: old(kMine, '<p>newer local</p>', now + 3_600_000), [kGone]: old(kGone, '<p>was synced once</p>', now - 60_000), [kNever]: old(kNever, '<p>never left this device</p>', now - 60_000), [kSame]: old(kSame, '<p>same</p>', now - 60_000) },
      crm_email_drafts_synced_v2: [kNewer, kMine, kGone, kSame],
    });
    const A = X.tab();
    await A.s.syncDrafts();
    eq(A.s.getDraft(kNewer)?.bodyHtml, '<p>server text</p>', 'the server\'s copy is newer: taken, as the old rule did');
    eq([A.s.getDraft(kMine)?.bodyHtml, (await brief(U1, kMine))?.body, A.s.draftHold(kMine)?.kind], ['<p>newer local</p>', '<p>server text</p>', 'changed'], 'this device\'s copy is newer and different: asked about, where the old rule overwrote the server');
    eq(A.s.getDraft(kGone), null, 'once on the server and now gone from it: removed here too, as the old rule did');
    eq([(await brief(U1, kNever))?.body, A.s.draftRev(kNever) !== null], ['<p>never left this device</p>', true], 'never on the server: sent up as a new draft');
    ok(A.s.draftRev(kSame) === (await brief(U1, kSame))?.rev && !A.s.draftUnsynced(kSame) && A.s.draftHold(kSame) === null, 'the same words on both sides: matched up without a question');
  }

  // ═══ 7. A long random run ═════════════════════════════════════════════════════════════════════════════════════════════════
  sect('random run');
  const seen: Record<string, number> = {};
  const count = (k: string) => { seen[k] = (seen[k] ?? 0) + 1; };
  const textOfLocal = (d: any): DraftText => ({ subject: d.subject, to: d.to, moreTo: d.moreTo, cc: d.cc, bcc: d.bcc, bodyHtml: d.bodyHtml });
  async function run(seed: number, steps: number) {
    let x = seed >>> 0;
    const rnd = () => { x = (x + 0x6D2B79F5) >>> 0; let t = x; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
    const pick = <T,>(a: T[]): T => a[Math.floor(rnd() * a.length)];
    const KEYS = [`fz:${seed}:a`, `fz:${seed}:b`];
    const WORDS = ['<p>alpha</p>', '<p>beta</p>', '<p>gamma</p>'];
    const X = makeBrowser(U1), Y = makeBrowser(U1);
    const tabs = [X.tab(), X.tab(), Y.tab()]; const home = [X, X, Y];
    const snap = async (br: Browser, t: Tab) => Object.fromEntries(await Promise.all(KEYS.map(async k => [k, { srv: await stored(U1, k), local: t.s.getDraft(k) as any, meta: br.meta(k), dirty: t.s.draftUnsynced(k) as boolean, hold: t.s.draftHold(k) as any }] as const)));
    for (let i = 0; i < steps; i++) {
      const ti = Math.floor(rnd() * 3), t = tabs[ti], br = home[ti], key = rnd() < 0.75 ? KEYS[0] : KEYS[1];
      const op = pick(['edit', 'edit', 'edit', 'push', 'push', 'push', 'sync', 'sync', 'sync', 'sync', 'sync', 'discard', 'send', 'send', 'net', 'wait', 'answer', 'answer', 'answer', 'answer']);
      const b4 = await snap(br, t);
      let chose: string | null = null;   // the draft the person made a choice about in this step (discard, send, an answer to a note): the "never lost" rules are about everything else
      if (op === 'edit') t.s.writeLocalDraft(mk(key, pick(WORDS)));
      else if (op === 'push') await t.s.pushDraft(key);
      else if (op === 'sync') { if (rnd() < 0.6) skew += 20_000; await t.s.syncDrafts(); for (const k of KEYS) await t.s.draftSettled(k); }
      else if (op === 'discard') { chose = key; t.s.deleteDraft(key); await t.s.draftSettled(key); }
      else if (op === 'net') br.offline = rnd() < 0.4;   // a connection that drops now and then, and comes back
      else if (op === 'wait') skew += 20_000;
      else if (op === 'send') {
        // What a window sends: a saved copy with nothing unsaved and no question open.
        const rev = t.s.draftRev(key);
        if (rev !== null && b4[key].local && !b4[key].dirty && !b4[key].hold) {
          const c = await CL(U1, key, rev);
          if (c.ok && c.claim) { await G.finishClaim(db, c.claim, 'sent'); chose = key; count('sent'); t.s.deleteDraft(key, { base: rev, reason: 'sent' }); await t.s.draftSettled(key); }
          else count(`send refused: ${c.code}`);
        }
      } else if (op === 'answer') {
        // Answer whichever note this browser has open, the way the two buttons in the email window do.
        const k = KEYS.find(q => b4[q].hold && b4[q].local);
        const f = k ? await t.s.fetchDraft(k) : null; const mine = k ? t.s.getDraft(k) : null;
        if (k && f && mine) {
          chose = k;
          const { updatedAt: _u, ...d } = mine; void _u;
          if (f.row) { if (rnd() < 0.5) { t.s.takeServerDraft(k, f.row); count('answer: load that version'); } else { t.s.writeLocalDraft(d, { base: f.row.rev }); await t.s.pushDraft(k, { base: f.row.rev }); count('answer: keep mine'); } }
          else if (rnd() < 0.5) { t.s.dropLocalDraft(k); count('answer: discard this copy'); } else { t.s.writeLocalDraft(d, { base: null }); await t.s.pushDraft(k, { base: null }); count('answer: keep as a new draft'); }
        }
      }
      const af = await snap(br, t);
      const where = `seed ${seed} step ${i} ${op} on ${key} by tab ${ti}`;
      for (const k of KEYS) {
        const b = b4[k], a = af[k];
        const wrote = !!a.srv && (!b.srv || a.srv.rev !== b.srv.rev);
        const removed = !!b.srv && !a.srv;
        if (wrote && chose !== k) {
          count('server write');
          // Nothing is ever written over a version the writer had not seen, and nothing is created by a copy of something that had been on the server.
          if (b.srv) ok(b.meta && !b.meta.del && b.meta.rev === b.srv.rev, `${where}: wrote over version ${b.srv.rev} while holding ${JSON.stringify(b.meta)}`);
          else ok(!b.meta || b.meta.rev === null, `${where}: created a draft from a copy that had been on the server (${JSON.stringify(b.meta)})`);
        }
        if (removed && !(op === 'send' && k === key)) {
          count('server removal');
          ok(b.meta && b.meta.rev === b.srv!.rev, `${where}: removed version ${b.srv!.rev} while holding ${JSON.stringify(b.meta)}`);
        }
        // Text the server has not got is never lost: it is still on the device, or the server now has it.
        if (b.dirty && b.local && chose !== k && !(op === 'edit' && k === key)) {
          const kept = a.local && same(textOfLocal(a.local), textOfLocal(b.local)), up = a.srv && same(a.srv.text, textOfLocal(b.local));
          ok(kept || up, `${where}: unsaved text ${JSON.stringify(b.local.bodyHtml)} was lost (device now ${JSON.stringify(a.local?.bodyHtml)}, server ${JSON.stringify(a.srv?.body)})`);
          if (up && !(b.srv && same(b.srv.text, textOfLocal(b.local)))) count('unsaved text sent up');
        }
        // After a sync with nothing unsaved, nothing waiting and no question open, the device shows exactly what the server has.
        if (op === 'sync' && !br.offline && !b.dirty && !b.meta?.del && !a.hold) {
          if (a.srv) ok(a.local && same(textOfLocal(a.local), a.srv.text) && a.meta?.rev === a.srv.rev, `${where}: after a sync the device has ${JSON.stringify(a.local?.bodyHtml)} @${a.meta?.rev}, the server ${JSON.stringify(a.srv.body)} @${a.srv.rev}`);
          else ok(!a.local, `${where}: after a sync the device still shows a draft the server no longer has`);
          if (b.local && !a.local) count('clean copy removed (sent or discarded elsewhere)');
          if (b.local && a.local && !same(textOfLocal(b.local), textOfLocal(a.local))) count('clean copy followed the server');
          if (!b.local && a.local) count('draft arrived from another device');
        }
        if (a.hold && (!b.hold || b.hold.kind !== a.hold.kind)) count(`note: ${a.hold.kind}`);
      }
    }
  }
  for (const seed of [11, 23, 37, 41, 59, 67, 73, 89]) await run(seed, 400);
  for (const must of ['server write', 'server removal', 'sent', 'unsaved text sent up', 'note: changed', 'note: sent', 'note: gone', 'clean copy followed the server', 'clean copy removed (sent or discarded elsewhere)', 'draft arrived from another device', 'answer: keep mine', 'answer: load that version', 'answer: keep as a new draft', 'answer: discard this copy'])
    ok((seen[must] ?? 0) > 0, `the random run never produced "${must}", so it proved nothing about it`);
  console.log(`  random run: ${Object.entries(seen).sort().map(([k, v]) => `${k} ×${v}`).join(' · ')}`);

  await pool.end(); await admin.end();
  if (failed) { console.log(`\ndraft-guard-flow: FAILED (${failed} of ${failed + passed} checks)`); process.exit(1); }
  console.log(`draft-guard-flow: ok (${passed} checks)`);
})().catch(e => { console.error('draft-guard-flow: crashed', e); process.exit(1); });
