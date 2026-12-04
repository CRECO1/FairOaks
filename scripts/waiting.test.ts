// "Who is waiting on whom": the per-person count behind the dashboard card, the owner's team table and the 8 am phone alert.
// Run: npx tsx scripts/waiting.test.ts
import assert from 'node:assert/strict';
import { tallyWaiting, textOwner, callIsMine, callIsDue, type WaitingData, type WaitingCall, type WaitingText, type WaitingTask, type WaitingDeal, type WaitingContact, type WaitingProfile } from '../src/lib/waiting';
import { waitingLine, waitingTotal, isQuietDeal, daysQuiet, QUIET_DAYS, NO_WAITING } from '../src/lib/waiting-rules';

const ZACK = 'z', BRIAN = 'b', ROBERT = 'r';
const profiles: WaitingProfile[] = [
  { id: ZACK, email: 'owner@example.com', first_name: 'Zachary A.', last_name: 'S', role: 'super_admin', business_unit: 'commercial' },
  { id: BRIAN, email: 'brian@crecotx.com', first_name: 'Brian', last_name: 'B', role: 'admin', business_unit: 'commercial' },
  { id: ROBERT, email: 'robert@example.com', first_name: 'Robert', last_name: 'R', role: 'agent', business_unit: 'commercial' },
];
const TODAY = '2026-12-03';
const NOW = new Date('2026-12-03T18:00:00Z').getTime();   // noon Central
const ago = (days: number) => new Date(NOW - days * 86_400_000).toISOString();
const contact = (id: string, over: Partial<WaitingContact> = {}): WaitingContact => ({ id, first_name: 'Pat', last_name: 'Lee', business_name: null, agent_id: null, lead_hold: false, ...over });
const call = (over: Partial<WaitingCall> = {}): WaitingCall => ({ id: 'c', caller_name: null, from_number: '+12105550100', callback_number: null, contact_id: null, deal_id: null, started_at: ago(1), follow_up_due: null, follow_up_assignee: null, summary: null, kind: 'call', ...over });
const text = (over: Partial<WaitingText> = {}): WaitingText => ({ id: 't', conversation_id: 'conv', from_number: '+12105550101', body: 'Is the space still available?', contact_id: null, sent_at: ago(2), ...over });
const task = (over: Partial<WaitingTask> = {}): WaitingTask => ({ agent_id: BRIAN, assigned_to: null, type: 'follow_up', due_date: '2026-12-01', status: 'open', completed_at: null, description: null, notes: null, ...over });
const deal = (over: Partial<WaitingDeal> = {}): WaitingDeal => ({ agent_id: BRIAN, assigned_agent_ids: [], stage: 'Prospect', last_touch: '2026-11-01', ...over });
const data = (over: Partial<WaitingData> = {}): WaitingData => ({ unit: 'commercial', profiles, calls: [], texts: [], tasks: [], deals: [], contacts: new Map(), ...over });
const tally = (d: WaitingData) => tallyWaiting(d, TODAY, NOW);

// ── Who answers a text (the call rule, since texts carry no owner) ──
assert.equal(textOwner('commercial', text(), contact('k', { agent_id: ROBERT }), profiles), ROBERT, 'a known contact goes to their own agent');
assert.equal(textOwner('commercial', text(), null, profiles), BRIAN, 'an unknown number on a commercial line goes to Brian');
assert.equal(textOwner('residential', text(), null, profiles), ZACK, 'an unknown number on a residential line goes to the owner');
assert.equal(textOwner('commercial', text({ body: 'Can Zack call me about the lease?' }), null, profiles), ZACK, 'asked for by name');
assert.equal(textOwner('commercial', text({ body: 'Question about the car wash on Rigsby' }), null, profiles), ZACK, "one of the owner's own properties");
assert.equal(textOwner('commercial', text(), contact('h', { agent_id: BRIAN, lead_hold: true }), profiles), ZACK, 'a lead on hold stays with the owner');
assert.equal(textOwner('commercial', text(), contact('g', { agent_id: 'someone-who-left' }), profiles), BRIAN, 'an agent who is not on the team falls through to the default');

// ── Whose call-back ──
assert.equal(callIsMine(call({ follow_up_assignee: BRIAN }), null, BRIAN, profiles), true);
assert.equal(callIsMine(call({ follow_up_assignee: BRIAN }), null, ZACK, profiles), false);
assert.equal(callIsMine(call(), null, ROBERT, profiles), true, 'an unassigned call-back is on everyone’s list');
assert.equal(callIsMine(call({ follow_up_assignee: BRIAN }), contact('h', { lead_hold: true }), BRIAN, profiles), false, 'a held lead’s call is not shown to the agent');
assert.equal(callIsMine(call({ follow_up_assignee: BRIAN }), contact('h', { lead_hold: true }), ZACK, profiles), true, '…it stays with the owner');
// A call-back chosen for a later day is not waiting yet; one due earlier today, or with no time at all, is.
assert.equal(callIsDue({ follow_up_due: null }, TODAY), true);
assert.equal(callIsDue({ follow_up_due: '2026-12-03T23:30:00Z' }, TODAY), true, 'later today (Central) counts');
assert.equal(callIsDue({ follow_up_due: '2026-12-04T05:30:00Z' }, TODAY), true, '11:30 pm Central is still today');
assert.equal(callIsDue({ follow_up_due: '2026-12-04T15:00:00Z' }, TODAY), false, 'tomorrow morning is not waiting yet');

// ── Rules shared with the dashboard ──
assert.equal(QUIET_DAYS, 14);
assert.equal(daysQuiet('2026-11-19', NOW), 14);
assert.equal(isQuietDeal({ stage: 'Prospect', last_touch: '2026-11-19' }, NOW), true, 'exactly 14 days is quiet, at every open stage');
assert.equal(isQuietDeal({ stage: 'Active', last_touch: '2026-11-20' }, NOW), false, '13 days is not');
assert.equal(isQuietDeal({ stage: 'Closed', last_touch: '2026-01-01' }, NOW), false);
assert.equal(isQuietDeal({ stage: 'Lost', last_touch: '2026-01-01' }, NOW), false);
assert.equal(isQuietDeal({ stage: 'Active', last_touch: null }, NOW), false);

// ── The tally ──
{
  const t = tally(data({
    calls: [
      call({ id: 'c1', follow_up_assignee: ZACK, started_at: ago(90) }),                      // very old: still counted (nothing ages out)
      call({ id: 'c2', follow_up_assignee: BRIAN, started_at: ago(1) }),
      call({ id: 'c3', follow_up_assignee: BRIAN, follow_up_due: '2026-12-08T15:00:00Z' }),   // chosen for next week: not yet
      call({ id: 'c4', started_at: ago(3) }),                                                 // unassigned: everyone
    ],
    texts: [text({ id: 't1', conversation_id: 'a', sent_at: ago(38) }), text({ id: 't2', conversation_id: 'b', contact_id: 'k' })],
    contacts: new Map([['k', contact('k', { agent_id: ROBERT })]]),
    tasks: [
      task({ due_date: '2026-11-12' }),                                                        // Brian, overdue 21 days
      task({ due_date: TODAY }),                                                               // Brian, due today
      task({ due_date: '2026-12-10' }),                                                        // not yet
      task({ assigned_to: ROBERT, agent_id: BRIAN, type: 'call', due_date: '2026-11-11' }),    // the assignee owns it
      task({ agent_id: ROBERT, type: 'call', due_date: '2026-11-11', description: 'From: Elkhorn Point opened' }),   // call-list call: carried over
      task({ agent_id: ROBERT, due_date: '2026-11-11', status: 'done' }),
      task({ agent_id: ROBERT, due_date: '2026-11-11', completed_at: '2026-11-12T00:00:00Z' }),
      task({ agent_id: ROBERT, due_date: null }),
      task({ agent_id: 'not-on-the-team', due_date: '2026-11-11' }),
    ],
    deals: [
      deal({ agent_id: BRIAN, assigned_agent_ids: [ZACK, BRIAN], last_touch: '2026-11-01' }),  // both, Brian once
      deal({ agent_id: ZACK, stage: 'Active', last_touch: '2026-11-30' }),                     // touched this week
      deal({ agent_id: ZACK, stage: 'Lost', last_touch: '2026-01-01' }),
    ],
  }));
  assert.deepEqual(t.get(ZACK), { callbacks: 2, texts: 0, overdue: 0, dueToday: 0, quietDeals: 1, oldestDays: 90 });
  assert.deepEqual(t.get(BRIAN), { callbacks: 2, texts: 1, overdue: 1, dueToday: 1, quietDeals: 1, oldestDays: 38 });
  assert.deepEqual(t.get(ROBERT), { callbacks: 1, texts: 1, overdue: 1, dueToday: 0, quietDeals: 0, oldestDays: 22 });
  assert.equal(t.size, 3, 'nobody outside the team appears');
  // Every text lands on exactly one person.
  assert.equal([...t.values()].reduce((s, x) => s + x.texts, 0), 2);
}
// Nothing open → everyone is at zero.
for (const v of tally(data()).values()) assert.deepEqual(v, { ...NO_WAITING, oldestDays: 0 });

// ── The words (the alert and the greeting print the same line) ──
assert.equal(waitingLine({ callbacks: 6, texts: 2, overdue: 3, dueToday: 1, quietDeals: 2 }), '6 call-backs · 2 texts · 3 overdue · 1 due today · 2 quiet deals');
assert.equal(waitingLine({ callbacks: 1, texts: 1, overdue: 1, dueToday: 1, quietDeals: 1 }), '1 call-back · 1 text · 1 overdue · 1 due today · 1 quiet deal');
assert.equal(waitingLine({ overdue: 29 }), '29 overdue');
assert.equal(waitingLine(NO_WAITING), '');
assert.equal(waitingTotal(NO_WAITING), 0);
assert.equal(waitingTotal({ callbacks: 6, texts: 2, overdue: 3, dueToday: 1, quietDeals: 2 }), 14);

console.log('waiting: ok');
