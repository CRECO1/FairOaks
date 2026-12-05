import { NextRequest, NextResponse } from 'next/server';
import { getCrmContext, unauthorized } from '@/lib/crm-auth';
import { userRateLimit } from '@/lib/user-ratelimit';
import { findRepeat, mailboxOf } from '@/lib/send-repeat';
import { repeatSentence } from '@/lib/send-threading';

/**
 * The repeat warning, asked BEFORE anything is sent.
 *
 *   POST { to, cc, bcc, subject, body }   ->   { repeat: RepeatInfo | null, line?: string }
 *
 * The Send button calls this before its countdown starts, so "Derek already got this email from you at 6:11 PM" shows at the
 * click instead of five seconds later. It only reads the caller's own sent mail and sends nothing. /api/gmail/send runs the very
 * same check again when the email really goes, so this route is a convenience and never the gate: any trouble here answers
 * "no repeat found" and the send pipeline decides.
 */
const list = (v: unknown) => String(v ?? '').split(/[,;]/).map(s => s.trim()).filter(Boolean).slice(0, 40);

export async function POST(req: NextRequest) {
  const ctx = await getCrmContext(req);
  if (!ctx) return unauthorized();
  try {
    if (!(await userRateLimit('gmail-send-check', ctx.userId, 600, '1 h')).success) return NextResponse.json({ repeat: null });
    const b = await req.json().catch(() => null) as Record<string, unknown> | null;
    const subject = String(b?.subject ?? '').slice(0, 500), bodyHtml = String(b?.body ?? '').slice(0, 400_000);
    const recipients = [...list(b?.to), ...list(b?.cc), ...list(b?.bcc)];
    if (!subject.trim() || !recipients.length) return NextResponse.json({ repeat: null });
    const mailbox = await mailboxOf(ctx.userId);
    const now = Date.now();
    const repeat = mailbox ? await findRepeat(mailbox, { recipients, subject, bodyHtml }, now) : null;
    return NextResponse.json({ repeat, ...(repeat ? { line: repeatSentence(repeat, now) } : {}) });
  } catch (e) {
    console.error('[gmail/send-check]', e instanceof Error ? e.message : e);
    return NextResponse.json({ repeat: null });
  }
}
