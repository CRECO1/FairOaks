import { safeEqual } from '@/lib/secret-compare';
import { NextRequest, NextResponse } from 'next/server';
import { adminClient } from '@/lib/supabase-admin';
import { sendPushToProfiles, crmLink, superAdminIds } from '@/lib/push';
import { chicagoHourDow, chicagoToday } from '@/lib/chicago-time';
import { loadWaiting, tallyWaiting } from '@/lib/waiting';
import { waitingLine, waitingTotal } from '@/lib/waiting-rules';
import { recordJobRun } from '@/lib/job-runs';

export const runtime = 'nodejs';
export const maxDuration = 60;

/**
 * GET /api/cron/attention-digest — Mon–Fri at 13:10/14:10 UTC and 21:10/22:10 UTC; only the run that lands on
 * 8 am (morning) or 4 pm (evening) Central does anything, so it is right in both CDT and CST. Secured with CRON_SECRET.
 *
 * Built from the Nov 2026 usage read (85% of alerts unread; 41 held leads; one agent with 33 overdue tasks):
 *  MORNING  • tags / assignments still unread after 20 h are re-sent (daily, up to 5 days) — the "very important" ones
 *           • ONE "Waiting on you" line per person: call-backs, texts, overdue / due-today tasks, deals gone quiet —
 *             the same tally as the dashboard (lib/waiting), so the phone and the dashboard never disagree.
 *             (Dec 2026: it used to count tasks only, call-list calls included, while six call-backs sat unmentioned.)
 *           • held leads waiting more than a day → account owner
 *           • Mondays: who on the team still has people or 5+ overdue tasks waiting → account owner
 *  EVENING  • ONE "who opened your emails today" alert (instant open alerts were turned off — they buried replies)
 * Phone alerts only; every row it reads already exists. Never throws on a single person's failure.
 * ?force=morning|evening runs it by hand; add &dry=1 to see exactly what would be sent without sending anything.
 * Each real run writes one line to the job log (crm_job_runs), so a morning that never ran shows up as late.
 */
const BU = 'commercial';
const iso = (ms: number) => new Date(ms).toISOString();

export async function GET(req: NextRequest) {
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret || !safeEqual(req.headers.get('authorization'), `Bearer ${cronSecret}`)) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const { hour, dow } = chicagoHourDow(new Date());
  const mode = hour === 8 ? 'morning' : hour === 16 ? 'evening' : null;
  const force = req.nextUrl.searchParams.get('force');   // lets the owner test it by hand: ?force=morning|evening
  const run = force === 'morning' || force === 'evening' ? force : mode;
  if (!run) return NextResponse.json({ ok: true, skipped: `not 8 am or 4 pm Central (hour ${hour})` });

  const dry = req.nextUrl.searchParams.get('dry') === '1';
  const db = adminClient();
  const { data: profs } = await db.from('crm_profiles').select('id, first_name, role').eq('business_unit', BU);
  const people = profs ?? [];
  const first = (id: string) => String(people.find(p => p.id === id)?.first_name ?? '?').replace(/\.$/, '');
  const out: Record<string, number> = {};
  const wouldSend: { to: string[]; title: string; body: string; tag: string }[] = [];
  const push = async (ids: string[], title: string, body: string, page: string, category: 'mentions' | 'leads' | 'opens', tag: string) => {
    if (dry) { wouldSend.push({ to: ids.map(first), title, body, tag }); return; }
    const r = await sendPushToProfiles(ids, { title, body, url: crmLink(page), tag, category, businessUnit: BU }, { db });
    out[tag] = (out[tag] ?? 0) + r.sent;
  };
  // One line in the job log per run that did its work (a dry run says so), then the answer.
  const finish = async () => {
    const sent = Object.values(out).reduce((a, b) => a + b, 0);
    await recordJobRun(db, 'attention-digest', true, dry ? `${run}: dry run, ${wouldSend.length} alert${wouldSend.length === 1 ? '' : 's'} would go out (nothing sent)` : `${run}: ${sent} alert${sent === 1 ? '' : 's'} reached a phone`, { run, dry, sent, ...out });
    return NextResponse.json(dry ? { ok: true, run, dry: true, would_send: wouldSend } : { ok: true, run, ...out });
  };

  try {
    if (run === 'evening') {
      const since = iso(Date.now() - 10 * 3600_000);
      const { data: opens } = await db.from('crm_notifications').select('recipient_id, message').eq('type', 'email_open').gte('created_at', since);
      const by = new Map<string, string[]>();
      for (const o of opens ?? []) by.set(o.recipient_id as string, [...(by.get(o.recipient_id as string) ?? []), String(o.message).replace(/^👁\s*/, '').replace(/ opened your email.*$/, '')]);
      for (const [id, names] of by) {
        const uniq = [...new Set(names)];
        await push([id], `${uniq.length} ${uniq.length === 1 ? 'person' : 'people'} opened your emails today`, `${uniq.slice(0, 4).join(', ')}${uniq.length > 4 ? ` +${uniq.length - 4} more` : ''}`, 'dashboard', 'opens', 'digest-opens');
      }
      return await finish();
    }

    // ── Morning ──
    // 1) Tags / assignments / shares still unread: re-send (they ask someone to do something).
    const { data: unread } = await db.from('crm_notifications').select('recipient_id, message, created_at')
      .in('type', ['mention', 'assignment', 'share']).is('read_at', null)
      .lt('created_at', iso(Date.now() - 20 * 3600_000)).gt('created_at', iso(Date.now() - 5 * 86400_000)).order('created_at', { ascending: false });
    const mine = new Map<string, string[]>();
    for (const n of unread ?? []) mine.set(n.recipient_id as string, [...(mine.get(n.recipient_id as string) ?? []), String(n.message)]);
    for (const [id, msgs] of mine) {
      if (!people.some(p => p.id === id)) continue;
      await push([id], `${msgs.length} tag${msgs.length === 1 ? '' : 's'} & assignment${msgs.length === 1 ? '' : 's'} still waiting on you`, msgs[0], 'dashboard', 'mentions', 'digest-tags');
    }

    // 2) What is waiting on each person — call-backs, texts, overdue / due-today tasks, quiet deals. Same tally as the dashboard.
    const today = chicagoToday();
    const tally = tallyWaiting(await loadWaiting(db, BU, today), today);
    for (const p of people) {
      const c = tally.get(p.id);
      if (!c || waitingTotal(c) === 0) continue;
      await push([p.id], 'Waiting on you', waitingLine(c), 'dashboard', 'mentions', 'digest-day');
    }

    // 3) Held leads waiting over a day → the account owner.
    const owners = await superAdminIds(db);
    const { count: held } = await db.from('crm_clients').select('id', { count: 'exact', head: true }).eq('lead_hold', true).eq('business_unit', BU).lt('created_at', iso(Date.now() - 86400_000));
    if (held) await push(owners, `${held} held lead${held === 1 ? '' : 's'} waiting for you`, 'Release them to an agent from the contact card, or work them yourself.', 'contacts', 'leads', 'digest-held');

    // 4) Mondays: the team roll-up for the account owner — anyone with a caller or texter waiting, or 5+ overdue tasks.
    //    (Quiet deals are in each person's daily line now, so the separate Monday "gone quiet" alert is gone.)
    if (dow === 1) {
      const parts = people.filter(p => !owners.includes(p.id)).flatMap(p => {
        const c = tally.get(p.id);
        if (!c || !(c.callbacks || c.texts || c.overdue >= 5)) return [];
        return [`${first(p.id)} ${waitingLine({ callbacks: c.callbacks, texts: c.texts, overdue: c.overdue })}`];
      });
      if (parts.length) await push(owners, 'Still waiting on the team', parts.join('; '), 'dashboard', 'mentions', 'digest-overdue');
    }
    return await finish();
  } catch (e) {
    console.error('[attention-digest]', e);
    await recordJobRun(db, 'attention-digest', false, `${run}: failed — ${e instanceof Error ? e.message : 'unknown error'}`, { run, dry });
    return NextResponse.json({ error: 'Digest failed' }, { status: 500 });
  }
}
