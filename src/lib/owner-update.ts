import type { SupabaseClient } from '@supabase/supabase-js';
import type { CrmContext } from '@/lib/crm-auth';
import { buildInquiries, buildTargeted, buildFunnel } from '@/lib/listing-inquiries';
import { saveSystemDraft } from '@/lib/system-drafts';

export type OwnerUpdate = { listingId: string; property: string; to: string; recipients: number; selfAddressed: boolean; subject: string; bodyHtml: string; interest: { asked: number; askedWeek: number; followedUp: number; targeted: number; deals: number } };

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/**
 * The owner's weekly update for one property, as an email DRAFT body (counts only, never names): how many people asked, how many got a follow-up, how many
 * businesses we reached out to, deals. The recipient is the property's landlord / owner contact(s). Returns null when there is nothing to say. Nothing is
 * ever sent from here: callers save it to the agent's Drafts for review. `ctx` is the agent the draft belongs to (their access rules and signature apply).
 */
export async function buildOwnerUpdate(db: SupabaseClient, ctx: CrmContext, listingId: string): Promise<OwnerUpdate | null> {
  const { data: l } = await db.from('crm_listings').select('id, name, address').eq('id', listingId).maybeSingle();
  if (!l) return null;
  const property = String(l.address ?? '').split(',')[0].trim() || String(l.name ?? 'your property');
  const inq = await buildInquiries(ctx, listingId); if (!inq.ok) return null;
  const tg = await buildTargeted(ctx, listingId);
  const f = await buildFunnel(ctx, listingId, inq.items, tg.total);
  const weekAgo = Date.now() - 7 * 86_400_000;
  const people = inq.items.filter(i => i.via !== 'deal' && i.via !== 'task');
  const interest = { asked: f.asked, askedWeek: people.filter(i => i.last_at && Date.parse(i.last_at) >= weekAgo).length, followedUp: f.followedUp, targeted: f.targeted, deals: f.deals };
  if (interest.asked + interest.targeted + interest.deals === 0) return null;

  const { data: lc } = await db.from('crm_listing_contacts').select('role, crm_clients(first_name, email)').eq('listing_id', listingId).limit(50);
  const owners = (lc ?? []).filter(r => /landlord|owner/i.test(String(r.role ?? ''))).map(r => (Array.isArray(r.crm_clients) ? r.crm_clients[0] : r.crm_clients) as { first_name?: string | null; email?: string | null } | null).filter(c => c?.email);
  const emails = [...new Set(owners.map(c => String(c!.email).trim().toLowerCase()))];
  const first = String(owners[0]?.first_name ?? '').trim();

  const li: string[] = [];
  if (interest.asked) li.push(`${interest.asked} ${interest.asked === 1 ? 'person has' : 'people have'} asked about the space${interest.askedWeek ? ` (${interest.askedWeek} in the last week)` : ''}${interest.followedUp ? `, and ${interest.followedUp} ${interest.followedUp === 1 ? 'has' : 'have'} had a follow-up from us` : ''}.`);
  if (interest.targeted) li.push(`We have reached out directly to ${interest.targeted} ${interest.targeted === 1 ? 'business' : 'businesses'} that look like a fit.`);
  if (interest.deals) li.push(`${interest.deals} ${interest.deals === 1 ? 'deal is' : 'deals are'} in progress.`);

  const { data: prof } = await db.from('crm_profiles').select('email_signature, email').eq('id', ctx.userId).maybeSingle();
  const sig = String((prof as { email_signature?: string | null } | null)?.email_signature ?? '');
  const agentEmail = String((prof as { email?: string | null } | null)?.email ?? '').trim().toLowerCase();
  // No landlord email on file: address the draft to the agent so it is never empty, with a note to forward it.
  const selfAddressed = emails.length === 0 && !!agentEmail;
  const forwardNote = selfAddressed ? `<p style="background:#fff7e6;border:1px solid #f0d9a8;padding:8px 10px;border-radius:6px"><b>For you to forward:</b> no landlord or owner email is linked to ${esc(property)} yet, so this draft is addressed to you. Link the owner on the property&apos;s Contacts tab and next week&apos;s draft will be addressed to them. Delete this box before forwarding.</p>` : '';
  const bodyHtml = `${forwardNote}<p>Hi ${esc(first || 'there')},</p><p>A quick update on ${esc(property)}:</p><ul>${li.map(x => `<li>${esc(x)}</li>`).join('')}</ul><p>I'll keep following up with each of them and send the full leasing report when you want it. Happy to talk it through any time.</p>${sig ? `<br>${sig}` : ''}`;
  return { listingId, property, to: selfAddressed ? agentEmail : emails.join(', '), recipients: emails.length, selfAddressed, subject: `${selfAddressed ? 'FORWARD: ' : ''}Weekly update: ${property}`, bodyHtml, interest };
}

/**
 * Save an owner update as a draft for `userId` (one per property per week). Run again in the same week it refreshes its own draft, unless that draft has been
 * opened or changed by the agent: then it is left exactly as it is and `kept` is true.
 */
export async function saveOwnerUpdateDraft(db: SupabaseClient, userId: string, u: OwnerUpdate): Promise<{ key: string; kept: boolean }> {
  const d = new Date(); const jan1 = new Date(d.getFullYear(), 0, 1); const wk = Math.ceil((((d.getTime() - jan1.getTime()) / 86_400_000) + jan1.getDay() + 1) / 7);
  const key = `ownerupdate:${u.listingId}:${d.getFullYear()}-W${wk}`;
  const how = await saveSystemDraft(db, { userId, key, subject: u.subject, to: u.to, bodyHtml: u.bodyHtml, label: `Owner update: ${u.property}`, by: 'ownerupdate' });
  return { key, kept: how === 'kept' };
}
