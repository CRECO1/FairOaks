// The words shown when a copy of an email draft is waiting for the person to choose (lib/draft-guard.ts): the full sentence in the
// email window, the short label on the Drafts list.
import type { DraftHold } from '@/lib/email-drafts';

const clock = (ms: number) => {
  const d = new Date(ms), CT = { timeZone: 'America/Chicago' } as const;
  const time = d.toLocaleTimeString('en-US', { ...CT, hour: 'numeric', minute: '2-digit' });
  return d.toLocaleDateString('en-US', CT) === new Date().toLocaleDateString('en-US', CT) ? time : `${time} on ${d.toLocaleDateString('en-US', { ...CT, month: 'short', day: 'numeric' })}`;
};

export function holdText(h: DraftHold): string {
  if (h.kind === 'changed') return `This draft was changed somewhere else at ${clock(h.at)}.`;
  if (h.kind === 'sent') return h.how === 'scheduled' ? `Already scheduled at ${clock(h.at)}. This copy cannot be sent.` : `Already sent at ${clock(h.at)}. This copy cannot be sent.`;
  if (h.kind === 'unknown') return `An earlier try to send this at ${clock(h.at)} never reported back, so it may already have gone out. Check your Sent folder first.`;
  return 'This draft was discarded somewhere else.';
}

export function holdLabel(h: DraftHold): string {
  if (h.kind === 'changed') return 'Changed somewhere else';
  if (h.kind === 'sent') return h.how === 'scheduled' ? 'Already scheduled' : 'Already sent';
  if (h.kind === 'unknown') return 'May already have gone out';
  return 'Discarded somewhere else';
}
