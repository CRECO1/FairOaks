// New-lead hold, server side (see supabase/lead-hold.sql).
//
// The insert trigger makes an inbound lead HELD and gives it to the broker, but intake code runs with the
// service-role key and works out its own owner BEFORE the insert (crecotx.com names Brian for the listings
// that aren't Zack's; an email lead lists the inbox it landed in as backup). Anything it then creates for
// the lead — the call-back task, the phone alert, the Prospect deal — must go to the contact's real owner,
// or the teammate hears about a lead the broker hasn't handed out yet.
import type { SupabaseClient } from '@supabase/supabase-js';

/**
 * Insert fields that put a NEW inbound lead on hold with the broker — Zack is the gate: every new lead stops with
 * him and only he hands it out. Spread LAST into the crm_clients insert of every automatic intake path (web forms,
 * webhook, email-lead import, listing alerts), so a lead is held whatever its lead_source says: the insert
 * trigger's source pattern missed labels it didn't know (a Zapier lead with a new source, Fair Oaks valuation
 * and market-report leads). Same rule as the trigger: only when there is exactly one broker (super_admin);
 * otherwise nothing is added and the lead is created as before.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
// Optional fields on purpose: spread after `agent_id: <picked owner>`, a required agent_id would be flagged
// (TS2783) even though overriding the picked owner is the point.
export async function newLeadHold(db: SupabaseClient<any, any, any>): Promise<{ lead_hold?: true; lead_hold_at?: string; agent_id?: string }> {
  const { data } = await db.from('crm_profiles').select('id').eq('role', 'super_admin').limit(2);
  if (!data || data.length !== 1) return {};
  return { lead_hold: true, lead_hold_at: new Date().toISOString(), agent_id: data[0].id as string };
}

/** The broker who holds this contact, or null when it is not on hold (or cannot be read). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function heldLeadOwner(db: SupabaseClient<any, any, any>, clientId: string | null | undefined): Promise<string | null> {
  if (!clientId) return null;
  const { data } = await db.from('crm_clients').select('agent_id, lead_hold').eq('id', clientId).maybeSingle();
  return data?.lead_hold ? ((data.agent_id as string | null) ?? null) : null;
}
