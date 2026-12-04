import { NextRequest, NextResponse } from 'next/server';
import { getCrmContext, isAdminRole, isSuperAdminRole, unauthorized, hiddenDealIds, heldClientIds } from '@/lib/crm-auth';
import { adminClient } from '@/lib/supabase-admin';
import { chicagoToday } from '@/lib/chicago-time';
import { loadWaiting, tallyWaiting, callIsDue, callIsMine, textOwner, contactName } from '@/lib/waiting';
import { waitingTotal } from '@/lib/waiting-rules';
import { ownerId } from '@/lib/tasks-view';

export const runtime = 'nodejs';

const VALID_UNITS = ['residential', 'commercial'] as const;
type BusinessUnit = typeof VALID_UNITS[number];
const toUnit = (val: string | null | undefined, fallback: BusinessUnit = 'commercial'): BusinessUnit =>
  (VALID_UNITS.includes(val as BusinessUnit) ? (val as BusinessUnit) : fallback);

/**
 * GET /api/crm/waiting?unit= — the dashboard's "People waiting on you" card.
 *   callbacks / texts : the signed-in person's own open call-backs and unanswered texts, longest-waiting first.
 *                       Nothing ages out: a call-back stays until someone marks it handled.
 *   team              : account owner only — per person, how much is waiting and for how long (counts, no contact details).
 *                       Teammates in this workspace first, then the other workspace (the owner's own line there too,
 *                       since nothing on this dashboard shows it: five residential call-backs sat unseen from the commercial side).
 * Read-only. The same tally feeds the 8 am phone alert (cron/attention-digest), so the two always agree.
 */
export async function GET(req: NextRequest) {
  const ctx = await getCrmContext(req);
  if (!ctx) return unauthorized();
  const sp = req.nextUrl.searchParams;
  const unit = isAdminRole(ctx.role) ? toUnit(sp.get('unit') ?? sp.get('business_unit'), toUnit(ctx.businessUnit)) : toUnit(ctx.businessUnit);
  const db = adminClient();
  const today = chicagoToday();
  try {
    const data = await loadWaiting(db, unit, today);
    const me = ctx.userId;
    const contactOf = (id: string | null) => (id ? data.contacts.get(id) ?? null : null);

    // Privacy, as every other list applies it: a lead still on hold stays with the broker, and a call filed on a deal
    // this person may not see stays hidden. (Only asked for when a waiting call is actually on a deal.)
    const held = await heldClientIds(ctx);
    const myCalls = data.calls.filter(c => callIsDue(c, today) && callIsMine(c, contactOf(c.contact_id), me, data.profiles) && !(c.contact_id && held.has(c.contact_id)));
    const hidden = myCalls.some(c => c.deal_id) ? new Set(await hiddenDealIds(ctx)) : new Set<string>();
    const callbacks = myCalls.filter(c => !(c.deal_id && hidden.has(c.deal_id))).map(c => ({
      id: c.id, name: contactName(contactOf(c.contact_id)) || c.caller_name || null, number: c.callback_number || c.from_number,
      contact_id: c.contact_id, since: c.started_at, voicemail: c.kind === 'voicemail', summary: c.summary ? c.summary.slice(0, 160) : null,
    }));
    const texts = data.texts
      .filter(t => textOwner(unit, t, contactOf(t.contact_id), data.profiles) === me && !(t.contact_id && held.has(t.contact_id)))
      .sort((a, b) => a.sent_at.localeCompare(b.sent_at))
      .map(t => ({ id: t.id, conversation_id: t.conversation_id, name: contactName(contactOf(t.contact_id)), number: t.from_number, contact_id: t.contact_id, since: t.sent_at, body: (t.body ?? '').slice(0, 160) }));

    const body: Record<string, unknown> = { unit, callbacks, texts };
    if (isSuperAdminRole(ctx.role)) {
      const nameOf = (p: { first_name: string | null; email: string | null }) => (p.first_name ?? '').replace(/\.$/, '') || p.email || 'Agent';
      const tally = tallyWaiting(data, today);
      const here = data.profiles.filter(p => p.id !== me)   // my own are the card above
        .map(p => ({ id: p.id, name: nameOf(p), unit, ...tally.get(p.id)! }))
        .sort((a, b) => waitingTotal(b) - waitingTotal(a));
      // The other workspace. Tasks follow the person, not the workspace, so only its own people's tasks count there.
      const other: BusinessUnit = unit === 'commercial' ? 'residential' : 'commercial';
      const od = await loadWaiting(db, other, today);
      const native = new Set(od.profiles.filter(p => p.business_unit === other).map(p => p.id));
      const ot = tallyWaiting({ ...od, tasks: od.tasks.filter(t => native.has(ownerId({ title: '', ...t }) ?? '')) }, today);
      const there = od.profiles
        .map(p => ({ id: `${other}:${p.id}`, name: p.id === me ? 'You' : nameOf(p), unit: other, ...ot.get(p.id)! }))
        .sort((a, b) => waitingTotal(b) - waitingTotal(a));
      body.team = [...here, ...there].filter(r => waitingTotal(r) > 0);
    }
    return NextResponse.json(body);
  } catch (e) {
    console.error('[api/crm/waiting]', e);
    return NextResponse.json({ error: 'Could not load what is waiting' }, { status: 500 });
  }
}
