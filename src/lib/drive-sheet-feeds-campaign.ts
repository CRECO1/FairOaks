import type { DriveContext } from '@/lib/drive-server';
import type { FeedData } from '@/lib/drive-sheet';
import { loadTouches } from '@/lib/drive-sheet-feeds-french';

// "Who opened, who to call" tabs for a listing's email campaigns. Replies first, then likely-real openers (opened twice, or later
// than two minutes after the send), then single opens right after the send (usually a mail filter), then the rest;
// unsubscribed / dead addresses last. Calls and meetings from any agent since the first send count as contacted.

const day = (iso: string | null | undefined) => iso ? new Date(iso).toLocaleDateString('en-CA', { timeZone: 'America/Chicago' }) : '';
const phone = (n: string | null | undefined) => { const d = String(n ?? '').replace(/\D/g, '').replace(/^1(?=\d{10}$)/, ''); return d.length === 10 ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : String(n ?? '').trim(); };
const chunk = <T,>(a: T[], n: number) => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, i * n + n));

type Client = { id: string; first_name: string | null; last_name: string | null; business_name: string | null; brokerage: string | null; phone: string | null; cell_phone: string | null; email: string | null; unsubscribed_at: string | null; tags: string[] | null; notes: string | null };
type Send = { client_id: string; campaign_id: string; sent_at: string | null; opened_at: string | null; open_count: number | null };

const AUTO_OPEN_MS = 120_000;
// Only the name to ask for is taken from the card's notes.
const askFor = (notes: string) => (/ASK FOR:\s*([^·\n]+)/.exec(notes)?.[1] ?? /Named contact:\s*([^\n]+?)\.?\s*(?:General inbox|Person|\n|$)/.exec(notes)?.[1] ?? '').trim();

async function build(dc: DriveContext, feed: string, title: string, campaignIds: string[]): Promise<FeedData> {
  const sends: Send[] = [];
  for (let from = 0; from < 20000; from += 1000) {
    const { data, error } = await dc.admin.from('crm_campaign_sends').select('client_id,campaign_id,sent_at,opened_at,open_count').in('campaign_id', campaignIds).eq('type', 'email').in('status', ['sent', 'delivered', 'opened', 'clicked']).order('id').range(from, from + 999);
    if (error) throw new Error('Could not read the campaign sends.');
    sends.push(...((data ?? []) as Send[])); if (!data || data.length < 1000) break;
  }
    const by = new Map<string, { opens: number; real: boolean; lastOpen: string; sent: string }>();
  for (const s of sends) {
    const e = by.get(s.client_id) ?? { opens: 0, real: false, lastOpen: '', sent: '' };
    if (s.opened_at) { e.opens += Math.max(1, s.open_count ?? 1); if ((s.open_count ?? 1) > 1 || !s.sent_at || Date.parse(s.opened_at) - Date.parse(s.sent_at) > AUTO_OPEN_MS) e.real = true; if (s.opened_at > e.lastOpen) e.lastOpen = s.opened_at; }
    if (s.sent_at && (!e.sent || s.sent_at < e.sent)) e.sent = s.sent_at;
    by.set(s.client_id, e);
  }
  const clients: Client[] = [];
  for (const part of chunk([...by.keys()], 100)) {
    const { data } = await dc.userDb.from('crm_clients').select('id,first_name,last_name,business_name,brokerage,phone,cell_phone,email,unsubscribed_at,tags,notes').in('id', part);
    clients.push(...((data ?? []) as Client[]));
  }
  const touches = await loadTouches(dc, clients.map(c => c.id));
  // A reply counts only when it reached the campaign sender's mailbox (brian@), so nobody else's mail shows here. The date only, no text.
  const replied = new Map<string, string>();
  for (const part of chunk(clients.map(c => c.id), 100)) {
    const { data } = await dc.admin.from('crm_deal_emails').select('client_id,email_at,created_at').neq('direction', 'sent').ilike('mailbox_email', 'brian@crecotx.com').in('client_id', part).limit(2000);
    for (const m of data ?? []) { const id = m.client_id as string, at = String(m.email_at ?? m.created_at ?? ''), sent = by.get(id)?.sent; if (sent && at >= sent && at > (replied.get(id) ?? '')) replied.set(id, at); }
  }
  const all = clients.map(c => {
    const e = by.get(c.id)!, t = (touches.get(c.id) ?? []).filter(x => !e.sent || x.at >= e.sent), last = t[t.length - 1];
    const dead = !!c.unsubscribed_at || (c.tags ?? []).some(x => /dead email|hard bounce|do not call/i.test(x));
    const num = phone(c.phone || c.cell_phone);
    const reply = replied.get(c.id) ?? '';
    const group = dead ? 6 : t.length ? 5 : reply ? 0 : e.real ? 1 : e.opens ? 2 : 3;
    const person = [c.first_name, c.last_name].filter(Boolean).join(' ').trim();
    const notes = c.notes ?? '';
    return { c, e, t, last, num, reply, person, ask: askFor(notes), group };
  }).sort((a, b) => a.group - b.group || Number(!a.num) - Number(!b.num) || b.e.opens - a.e.opens || Number(!(a.person || a.ask)) - Number(!(b.person || b.ask)) || b.e.lastOpen.localeCompare(a.e.lastOpen) || String(a.c.business_name ?? '').localeCompare(String(b.c.business_name ?? '')));
  const NEXT = ['Replied', 'Call', 'Maybe (opened instantly)', '', '', 'Called', 'Skip'];
  // Kept short on purpose: only people who opened, replied or were already contacted. Neither can be undone, so a row (and its team note) stays.
  const rows = all.filter(r => r.e.opens || r.reply || r.t.length).map(r => ({
    key: r.c.id,
    cells: [NEXT[r.group] || 'Call', r.person || r.ask, r.c.business_name || r.c.brokerage || '', r.num, String(r.e.opens || ''), r.c.email ?? '', r.last ? day(r.last.at) : ''],
  }));
  return {
    feed, title,
    header: ['What to do', 'Contact', 'Company', 'Phone', 'Opens', 'Email', 'Last call'],
    widths: [190, 230, 240, 130, 60, 250, 100], rows, extraHeaders: ['Notes'], freezeCols: 0, layout: 2,
  };
}

export const buildCampBullis = (dc: DriveContext) => build(dc, 'camp_bullis_calls', 'Camp Bullis', ['f68dc174-1af9-4adb-a083-72c7dc44d517']);
export const buildVantage = (dc: DriveContext) => build(dc, 'vantage_calls', '8026 Vantage', ['2ee8ef72-8afb-4c45-b4f0-0187ad7e1804', '2054d179-67dc-48de-b4b6-7ab4784f3b10']);
