import { NextRequest, NextResponse } from 'next/server';
import { getCrmContext, unauthorized } from '@/lib/crm-auth';
import { contactEmailNote } from '@/lib/contact-email-check';
import { checkDomains, domainOfEmail } from '@/lib/email-domain-check';
import { FREE_MAIL } from '@/lib/email-risk';
import { emailProblem } from '@/lib/esign-email-check';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * POST /api/crm/email-check   { email: string } | { emails: string[] }   (at most 300)
 *
 * What looks off about an email address typed onto a contact card or sitting in an import file: not an address, a
 * likely typo of a common provider, a placeholder, or a domain that cannot receive email. It only advises: nothing is
 * saved, nothing is blocked, and nothing is sent to the address. The domain part is a free DNS lookup made from here.
 *
 * Answer: { notes: { [email]: { level, text, suggestion? } } } with an entry only for addresses that have something to say.
 */
export async function POST(req: NextRequest) {
  const ctx = await getCrmContext(req);
  if (!ctx) return unauthorized();
  const body = await req.json().catch(() => null) as { email?: unknown; emails?: unknown } | null;
  const raw = Array.isArray(body?.emails) ? body!.emails : [body?.email];
  const emails = [...new Set(raw.filter((e): e is string => typeof e === 'string' && !!e.trim()).map(e => e.trim()))];
  if (!emails.length) return NextResponse.json({ notes: {} });
  if (emails.length > 300) return NextResponse.json({ error: 'At most 300 addresses at a time' }, { status: 400 });

  // Only well-formed addresses are worth a lookup.
  const domains = emails.filter(e => !emailProblem(e)).map(domainOfEmail).filter(Boolean);
  const verdicts = await checkDomains(domains, { skip: FREE_MAIL, budgetMs: emails.length > 1 ? 15_000 : 4000 }).catch(() => new Map());
  const notes: Record<string, unknown> = {};
  for (const e of emails) {
    const note = contactEmailNote(e, verdicts.get(domainOfEmail(e)));
    if (note) notes[e] = note;
  }
  return NextResponse.json({ notes });
}
