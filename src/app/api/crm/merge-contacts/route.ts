import { NextRequest, NextResponse } from 'next/server';
import { getCrmContext, unauthorized, forbidden } from '@/lib/crm-auth';

/**
 * POST /api/crm/merge-contacts — SWITCHED OFF (2026-12-04) until the rebuilt merge is live.
 *
 * The version that stood here moved 7 of the 26 kinds of records linked to a contact and then deleted the duplicate
 * card. Campaign sends, filed emails, opens and clicks, calls, texts, property links and owner reports stayed behind:
 * some were deleted with the card (ON DELETE CASCADE), some were left pointing at nothing. When both cards were in the
 * same campaign the move itself failed, the error was ignored, and the duplicate's rows were deleted. It also dropped a
 * duplicate's unsubscribe, which made a bounced or unsubscribed person mailable again on the kept card.
 *
 * So it refuses rather than lose anything. Nothing is read or written here. The replacement moves every linked record
 * in one all-or-nothing database step (see the plan "Cleaner contacts", Stage B).
 */
export async function POST(req: NextRequest) {
  const ctx = await getCrmContext(req);
  if (!ctx) return unauthorized();
  if (ctx.role !== 'super_admin') return forbidden('Only a super admin can merge contacts.');
  return NextResponse.json(
    { error: 'Merging contacts is switched off while it is rebuilt so that every linked record moves with the card. Nothing was changed.' },
    { status: 409 },
  );
}
