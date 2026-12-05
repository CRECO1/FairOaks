// What to tell a person about an email address as they type it onto a contact card: never blocks, only says what looks
// off, in contact words (the e-sign screen words the same findings for signers). No database, no network.
import { emailProblem, emailOddity } from '@/lib/esign-email-check';
import type { DomainVerdict } from '@/lib/email-domain-check';

export interface EmailNote {
  /** 'problem' = not an address at all · 'warning' = an address, but probably wrong. */
  level: 'problem' | 'warning';
  text: string;
  /** A corrected address to offer with one tap, when there is an obvious one. */
  suggestion?: string;
}

/** The note for an address, given what the domain check said about its domain (omit when it has not run). */
export function contactEmailNote(raw: string, domain?: DomainVerdict): EmailNote | null {
  const e = String(raw ?? '').trim();
  if (!e) return null;
  const problem = emailProblem(e);
  if (problem) return { level: 'problem', text: problem.replace(' — ', ': ') };
  const o = emailOddity(e);
  if (o?.kind === 'typo') return { level: 'warning', text: `Did you mean ${o.suggestion}?`, suggestion: o.suggestion };
  if (o?.kind === 'ending') return { level: 'warning', text: `The ending “.${o.ending}” looks like a typo for “.com”.` };
  if (o?.kind === 'placeholder-domain' || o?.kind === 'placeholder-name') return { level: 'warning', text: 'This looks like a placeholder, not a real address.' };
  if (o?.kind === 'no-reply') return { level: 'warning', text: 'A no-reply address will not reach a person.' };
  if (domain === 'dead') return { level: 'warning', text: `The domain “${e.toLowerCase().split('@')[1]}” does not look able to receive email. Check the spelling.` };
  return null;
}
