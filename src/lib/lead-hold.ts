// New-lead hold, server side (see supabase/lead-hold.sql).
//
// The insert trigger makes an inbound lead HELD and gives it to the broker, but intake code runs with the
// service-role key and works out its own owner BEFORE the insert (crecotx.com names Brian for the listings
// that aren't Zack's; an email lead lists the inbox it landed in as backup). Anything it then creates for
// the lead — the call-back task, the phone alert, the Prospect deal — must go to the contact's real owner,
// or the teammate hears about a lead the broker hasn't handed out yet.
import type { SupabaseClient } from '@supabase/supabase-js';

/** The broker who holds this contact, or null when it is not on hold (or cannot be read). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function heldLeadOwner(db: SupabaseClient<any, any, any>, clientId: string | null | undefined): Promise<string | null> {
  if (!clientId) return null;
  const { data } = await db.from('crm_clients').select('agent_id, lead_hold').eq('id', clientId).maybeSingle();
  return data?.lead_hold ? ((data.agent_id as string | null) ?? null) : null;
}
