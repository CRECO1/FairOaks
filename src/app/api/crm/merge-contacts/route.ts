import { NextRequest, NextResponse } from 'next/server';
import { createHash } from 'node:crypto';
import { getCrmContext, isSuperAdminRole, unauthorized, forbidden, dbError } from '@/lib/crm-auth';
import { adminClient } from '@/lib/supabase-admin';
import { writeAuditLog } from '@/lib/audit';
import { describeChanges, describeFolds, describeLinks, linkTotal, planMerge, type Card } from '@/lib/merge-contacts-rules';

/**
 * POST /api/crm/merge-contacts: merge two contact cards so that NOTHING is lost. Account owner (super admin) only.
 *
 * The moving is done by one all-or-nothing database function, crm_merge_contacts (supabase/contact-merge-2026-12.sql):
 * every record that points at the duplicate is repointed to the kept card, rows that would clash are combined and kept
 * in full in a merge record, and only then is the duplicate deleted. The function refuses, changing nothing, if the
 * database has a link to contacts it has no rule for, if either card changed since the preview, if the result would make
 * an unsubscribed or bounced address mailable again, or if anything still points at the duplicate after the moves.
 * What the kept card's own fields become is worked out here, by src/lib/merge-contacts-rules.ts (planMerge).
 *
 *   { action: 'list', ids }                       linked-record counts per card (for the window)
 *   { action: 'pairs' }                           pairs someone has marked "not duplicates"
 *   { action: 'preview', keeperId, dupId }        the merge, done for real and undone: exactly what would move
 *   { action: 'merge', keeperId, dupId, stamp }   the merge. `stamp` is from the preview: a card edited since → refused
 *   { action: 'not-duplicates', ids, undo? }      remember that these cards are different people (or forget it again)
 *
 * The version that stood here before 2026-12-04 moved 7 of the 47 places a contact's id is kept. It is gone.
 */
export const maxDuration = 60;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const cardName = (c: Card) => `${String(c.first_name ?? '')} ${String(c.last_name ?? '')}`.trim() || String(c.business_name ?? '') || String(c.email ?? '') || 'a card with no name';
const today = () => new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'America/Chicago' });
const stampOf = (keeper: Card, dup: Card) => createHash('sha256').update(JSON.stringify([keeper, dup])).digest('hex');
const pairOf = (a: string, b: string) => (a < b ? [a, b] : [b, a]) as [string, string];

// What the database function says when it refuses, in words for the person at the screen. Nothing was changed in any of these.
const REFUSALS: Record<string, string> = {
  UNKNOWN_LINK: 'The CRM has gained a new kind of record linked to contacts since the merge was built, and the merge does not know how to move it yet. Nothing was changed.',
  CHANGED: 'One of these cards was changed after the preview was shown. Nothing was merged. Open the preview again.',
  WOULD_REOPEN: 'This merge would have made an unsubscribed or bounced address mailable again, so it was stopped. Nothing was changed.',
  LEFT_BEHIND: 'Some records could not be moved to the kept card, so the merge was stopped. Nothing was changed.',
  NOT_FOUND: 'One of these cards no longer exists. Close this window and open Merge duplicates again.',
  DIFFERENT_WORKSPACE: 'These two cards are in different workspaces and cannot be merged.',
  SAME_CARD: 'Pick two different cards.',
  BAD_PATCH: 'The merge tried to set a field it is not allowed to set, so it was stopped. Nothing was changed.',
};
function refusal(context: string, err: { message?: string } | null) {
  const msg = err?.message ?? '';
  const code = Object.keys(REFUSALS).find(c => msg.startsWith(c));
  if (!code) return dbError(context, err);
  console.error(`[${context}] refused: ${msg}`);
  return NextResponse.json({ error: REFUSALS[code], code, detail: msg }, { status: 409 });
}

export async function POST(req: NextRequest) {
  const ctx = await getCrmContext(req);
  if (!ctx) return unauthorized();
  if (!isSuperAdminRole(ctx.role)) return forbidden('Only the account owner can merge contacts.');
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  const action = String(body?.action ?? '');
  const db = adminClient();
  const unit = ctx.businessUnit ?? 'commercial';
  const idList = (v: unknown, max: number) => (Array.isArray(v) ? [...new Set(v.map(String).filter(x => UUID.test(x)))].slice(0, max) : []);
  /** Only cards of the caller's own workspace are ever counted, previewed, merged or marked. */
  const inUnit = async (ids: string[]) => {
    if (!ids.length) return [] as string[];
    const { data } = await db.from('crm_clients').select('id').in('id', ids).eq('business_unit', unit);
    return (data ?? []).map(r => r.id as string);
  };

  if (action === 'pairs') {
    const { data, error } = await db.from('crm_contact_review').select('client_a, client_b').eq('kind', 'not_duplicates').eq('business_unit', unit).limit(5000);
    if (error) return dbError('api/crm/merge-contacts pairs', error);
    return NextResponse.json({ pairs: (data ?? []).map(r => [r.client_a, r.client_b]) });
  }

  if (action === 'list') {
    const ids = await inUnit(idList(body?.ids, 400));
    if (!ids.length) return NextResponse.json({ counts: {} });
    const { data, error } = await db.rpc('crm_contact_link_counts', { p_ids: ids });
    if (error) return dbError('api/crm/merge-contacts list', error);
    const counts: Record<string, { total: number; lines: { say: string; n: number }[] }> = {};
    for (const [id, c] of Object.entries((data ?? {}) as Record<string, Record<string, number>>)) counts[id] = { total: linkTotal(c), lines: describeLinks(c) };
    return NextResponse.json({ counts });
  }

  if (action === 'not-duplicates') {
    const ids = await inUnit(idList(body?.ids, 8));
    if (ids.length < 2) return NextResponse.json({ error: 'Pick at least two cards.' }, { status: 400 });
    const pairs: [string, string][] = [];
    for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) pairs.push(pairOf(ids[i], ids[j]));
    for (const [a, b] of pairs) {
      if (body?.undo === true) {
        const { error } = await db.from('crm_contact_review').delete().eq('kind', 'not_duplicates').eq('client_a', a).eq('client_b', b);
        if (error) return dbError('api/crm/merge-contacts not-duplicates undo', error);
      } else {
        const { error } = await db.from('crm_contact_review').insert({ kind: 'not_duplicates', client_a: a, client_b: b, business_unit: unit, created_by: ctx.userId });
        if (error && error.code !== '23505') return dbError('api/crm/merge-contacts not-duplicates', error);   // 23505: already marked
      }
    }
    return NextResponse.json({ ok: true, pairs });
  }

  if (action !== 'preview' && action !== 'merge') return NextResponse.json({ error: 'Unknown action' }, { status: 400 });

  const keeperId = String(body?.keeperId ?? ''), dupId = String(body?.dupId ?? '');
  if (!UUID.test(keeperId) || !UUID.test(dupId) || keeperId === dupId) return NextResponse.json({ error: REFUSALS.SAME_CARD }, { status: 400 });

  // Both cards exactly as the database holds them: the plan is worked out from these, and the database function is
  // given the same two so that it refuses if either was edited in between.
  const { data: two, error: readErr } = await db.rpc('crm_contact_merge_cards', { p_a: keeperId, p_b: dupId });
  if (readErr) return dbError('api/crm/merge-contacts read', readErr);
  const keeper = (two as { a: Card | null; b: Card | null } | null)?.a, dup = (two as { a: Card | null; b: Card | null } | null)?.b;
  if (!keeper || !dup) return NextResponse.json({ error: REFUSALS.NOT_FOUND, code: 'NOT_FOUND' }, { status: 409 });
  if (keeper.business_unit !== unit || dup.business_unit !== unit) return forbidden('These cards are not in your workspace.');

  const addresses = [keeper, dup].flatMap(c => [c.email, ...(Array.isArray(c.extra_emails) ? c.extra_emails : [])]).filter((e): e is string => typeof e === 'string' && e.trim() !== '').map(e => e.trim().toLowerCase());
  const { data: deadRows, error: deadErr } = addresses.length
    ? await db.from('crm_dead_emails').select('email').in('email', [...new Set(addresses)])
    : { data: [] as { email: string }[], error: null };
  if (deadErr) return dbError('api/crm/merge-contacts dead list', deadErr);   // never guess "not dead": that could re-open an address
  const plan = planMerge(keeper, dup, { deadEmails: new Set((deadRows ?? []).map(r => r.email)), today: today() });
  const stamp = stampOf(keeper, dup);
  const needsConfirm = plan.warnings.some(w => w.kind === 'unsubscribe' || w.kind === 'held-lead');
  const call = (dry: boolean) => db.rpc('crm_merge_contacts', { p_keeper: keeperId, p_dup: dupId, p_by: ctx.userId, p_patch: plan.patch, p_expect: { keeper, dup }, p_dry: dry });

  if (action === 'preview') {
    const { data, error } = await call(true);
    if (error) return refusal('api/crm/merge-contacts preview', error);
    const r = (data ?? {}) as { records_moved?: number; moved?: Record<string, number>; folded?: { table?: string }[] };
    return NextResponse.json({
      stamp, needsConfirm,
      keeperName: cardName(keeper), dupName: cardName(dup),
      recordsMoved: Number(r.records_moved ?? 0),
      moves: describeLinks(r.moved),
      combined: describeFolds(r.folded),
      changes: describeChanges(keeper, plan.patch),
      conflicts: plan.conflicts.map(c => ({ say: c.say, kept: c.kept, other: c.other })),
      warnings: plan.warnings,
    });
  }

  // ── the merge ──
  if (String(body?.stamp ?? '') !== stamp) return NextResponse.json({ error: REFUSALS.CHANGED, code: 'CHANGED' }, { status: 409 });
  if (needsConfirm && body?.confirmed !== true) return NextResponse.json({ error: 'Tick the box under the note first.', code: 'CONFIRM' }, { status: 400 });
  const { data, error } = await call(false);
  if (error) return refusal('api/crm/merge-contacts merge', error);
  const r = (data ?? {}) as { merge_id?: string; records_moved?: number; moved?: Record<string, number>; folded?: { table?: string }[]; keeper?: Card };
  await writeAuditLog({
    actorId: ctx.userId, action: 'merge_contacts', targetType: 'contact', targetId: keeperId, req,
    metadata: {
      merge_id: r.merge_id, kept: cardName(keeper), duplicate_id: dupId, duplicate: cardName(dup),
      records_moved: r.records_moved ?? 0, moved: r.moved ?? {}, combined: (r.folded ?? []).map(f => f.table),
      noted_as_also_on_file: plan.conflicts.map(c => c.field), warnings: plan.warnings.map(w => w.kind),
    },
  });
  // The kept card as it now is, for the screen. Its unsubscribe code stays on the server.
  const { unsubscribe_token: _code, ...card } = (r.keeper ?? {}) as Card;
  void _code;
  return NextResponse.json({ ok: true, mergeId: r.merge_id, recordsMoved: Number(r.records_moved ?? 0), keeper: card, keeperName: cardName(keeper), dupName: cardName(dup) });
}
