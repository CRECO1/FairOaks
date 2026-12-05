// "Held back" and "bounced", in one place with no database in it: the words the campaign sender writes on a send it
// decided not to make, how the screens read those words back, and the per-campaign counts (sent, bounced, held back).
// Used by the campaign sender, the market report, the campaign list, the campaign screens and the release route.

/** Why a recipient was not mailed although nothing is wrong with the campaign. */
export type HoldReason = 'guessed-pattern' | 'bounced-domain' | 'dead-domain';

/** Every held-back send's note starts with this, so a screen can tell "held back" from any other skip. */
export const HELD_PREFIX = 'Held to protect deliverability';

/** The tag a person puts on a contact to say "this address is good": the risky-address hold then lets it through. */
export const EMAIL_OK_TAG = 'Email OK';

/** The note saved on the send row. The first two wordings are the ones already on file since October 2026. */
export function heldMessage(reason: HoldReason, domain?: string): string {
  if (reason === 'dead-domain') return `${HELD_PREFIX}: the domain cannot receive email${domain ? ` (${domain})` : ''}`;
  return `${HELD_PREFIX}: unverified address (${reason === 'guessed-pattern' ? 'guessed-style' : 'domain has bounced before'})`;
}

export const isHeldBack = (s: { status?: string | null; error_message?: string | null }) =>
  s.status === 'skipped' && String(s.error_message ?? '').startsWith(HELD_PREFIX);

/** Read the reason back from a saved note. null when the send was not held back. */
export function holdReasonOf(note: string | null | undefined): HoldReason | null {
  const n = String(note ?? '');
  if (!n.startsWith(HELD_PREFIX)) return null;
  if (n.includes('cannot receive email')) return 'dead-domain';
  if (n.includes('guessed-style')) return 'guessed-pattern';
  return 'bounced-domain';
}

/** A few plain words for a person. */
export const HOLD_LABEL: Record<HoldReason, string> = {
  'guessed-pattern': 'the address looks guessed and has never been mailed',
  'bounced-domain': 'another address at this domain bounced',
  'dead-domain': 'the domain cannot receive email',
};

export interface SendLite { client_id: string; status: string; error_message?: string | null; type?: string | null }

/**
 * Who is held back right now: people whose NEWEST send for this campaign was held back. `sends` must be newest first.
 * Someone held back last month and mailed this month is not held back.
 */
export function heldBackNow<T extends SendLite>(sends: T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const s of sends) {
    if (seen.has(s.client_id)) continue;
    seen.add(s.client_id);
    if (isHeldBack(s)) out.push(s);
  }
  return out;
}

export interface DeliveryCounts {
  /** Emails that went out. */
  sent: number;
  /** People whose email bounced. */
  bounced: number;
  /** Whole percent of sent, null until something has been sent. */
  bounceRate: number | null;
  /** People held back right now. */
  held: number;
}

/** The numbers shown on a campaign. `bouncedClientIds` = people with a bounce logged for this campaign. */
export function deliveryCounts(sendsNewestFirst: SendLite[], bouncedClientIds: Iterable<string>): DeliveryCounts {
  const sent = sendsNewestFirst.filter(s => s.status === 'sent' && (s.type ?? 'email') === 'email').length;
  const bounced = new Set(bouncedClientIds).size;
  return { sent, bounced, bounceRate: sent > 0 ? Math.round((bounced / sent) * 100) : null, held: heldBackNow(sendsNewestFirst).length };
}

/** How worried to look: the sender itself pauses a campaign at 8%. */
export const bounceTone = (rate: number | null): 'ok' | 'watch' | 'bad' => (rate == null || rate < 4 ? 'ok' : rate < 8 ? 'watch' : 'bad');
