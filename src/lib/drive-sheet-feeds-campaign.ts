import type { DriveContext } from '@/lib/drive-server';
import type { FeedData } from '@/lib/drive-sheet';
import { loadTouches } from '@/lib/drive-sheet-feeds-french';

// "Who opened, who to call" tabs for a listing's email campaigns. Openers first (most opens on top), then the rest;
// unsubscribed / dead addresses last. Calls and meetings from any agent since the first send count as contacted.

const day = (iso: string | null | undefined) => iso ? new Date(iso).toLocaleDateString('en-CA', { timeZone: 'America/Chicago' }) : '';
const phone = (n: string | null | undefined) => { const d = String(n ?? '').replace(/\D/g, '').replace(/^1(?=\d{10}$)/, ''); return d.length === 10 ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : String(n ?? '').trim(); };
const chunk = <T,>(a: T[], n: number) => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, i * n + n));

type Client = { id: string; first_name: string | null; last_name: string | null; business_name: string | null; brokerage: string | null; phone: string | null; cell_phone: string | null; email: string | null; city: string | null; state: string | null; unsubscribed_at: string | null; tags: string[] | null };
type Send = { client_id: string; campaign_id: string; sent_at: string | null; opened_at: string | null; open_count: number | null };

async function build(dc: DriveContext, feed: string, title: string, campaignIds: string[]): Promise<FeedData> {
  const sends: Send[] = [];
  for (let from = 0; from < 20000; from += 1000) {
    const { data, error } = await dc.admin.from('crm_campaign_sends').select('client_id,campaign_id,sent_at,opened_at,open_count').in('campaign_id', campaignIds).eq('type', 'email').in('status', ['sent', 'delivered', 'opened', 'clicked']).order('id').range(from, from + 999);
    if (error) throw new Error('Could not read the campaign sends.');
    sends.push(...((data ?? []) as Send[])); if (!data || data.length < 1000) break;
  }
  const { data: camps } = await dc.admin.from('crm_campaigns').select('id,name').in('id', campaignIds);
  const campName = new Map((camps ?? []).map(c => [c.id as string, String(c.name).split(' — ').pop() ?? '']));
  const by = new Map<string, { opens: number; lastOpen: string; sent: string; camps: Set<string> }>();
  for (const s of sends) {
    const e = by.get(s.client_id) ?? { opens: 0, lastOpen: '', sent: '', camps: new Set<string>() };
    if (s.opened_at) { e.opens += Math.max(1, s.open_count ?? 1); if (s.opened_at > e.lastOpen) e.lastOpen = s.opened_at; }
    if (s.sent_at && (!e.sent || s.sent_at < e.sent)) e.sent = s.sent_at;
    e.camps.add(campName.get(s.campaign_id) ?? ''); by.set(s.client_id, e);
  }
  const clients: Client[] = [];
  for (const part of chunk([...by.keys()], 100)) {
    const { data } = await dc.userDb.from('crm_clients').select('id,first_name,last_name,business_name,brokerage,phone,cell_phone,email,city,state,unsubscribed_at,tags').in('id', part);
    clients.push(...((data ?? []) as Client[]));
  }
  const touches = await loadTouches(dc, clients.map(c => c.id));
  const all = clients.map(c => {
    const e = by.get(c.id)!, t = (touches.get(c.id) ?? []).filter(x => !e.sent || x.at >= e.sent), last = t[t.length - 1];
    const dead = !!c.unsubscribed_at || (c.tags ?? []).some(x => /dead email|hard bounce|do not call/i.test(x));
    const num = phone(c.phone || c.cell_phone), alt = phone(c.cell_phone);
    const group = dead ? 4 : t.length ? 3 : e.opens ? 1 : 2;
    return { c, e, t, last, dead, num, alt: alt !== num ? alt : '', group };
  }).sort((a, b) => a.group - b.group || Number(!a.num) - Number(!b.num) || b.e.opens - a.e.opens || b.e.lastOpen.localeCompare(a.e.lastOpen) || String(a.c.business_name ?? '').localeCompare(String(b.c.business_name ?? '')));
  const NEXT = ['', 'CALL - opened', 'Not opened yet', 'Contacted', 'Skip - unsubscribed / bad email'];
  const rows = all.map((r, i) => ({
    key: r.c.id,
    cells: [String(i + 1), r.group === 1 && !r.num ? 'Opened - need a number' : NEXT[r.group], [r.c.first_name, r.c.last_name].filter(Boolean).join(' ').trim(), r.c.business_name || r.c.brokerage || '', r.num, r.alt, r.e.opens ? 'YES' : 'no', String(r.e.opens || ''), day(r.e.lastOpen), r.c.email ?? '', [r.c.city, r.c.state].filter(Boolean).join(', '), r.last ? day(r.last.at) : '', r.last ? [r.last.who, r.last.outcome].filter(Boolean).join(' · ') : '', r.t.filter(x => x.text).map(x => `${day(x.at)} ${x.who}: ${x.text}`).join('  |  '), day(r.e.sent), [...r.e.camps].filter(Boolean).join('; ')],
  }));
  return {
    feed, title,
    header: ['#', 'What to do', 'Contact', 'Company', 'Phone', 'Other phone', 'Opened', 'Opens', 'Last opened', 'Email', 'City', 'Last call', 'Call result', 'Call notes', 'Emailed', 'List'],
    widths: [40, 170, 160, 230, 120, 120, 70, 60, 95, 230, 140, 95, 150, 340, 95, 150], rows, extraHeaders: ['Team notes'], freezeCols: 3, layout: 1,
  };
}

export const buildCampBullis = (dc: DriveContext) => build(dc, 'camp_bullis_calls', 'Camp Bullis', ['f68dc174-1af9-4adb-a083-72c7dc44d517']);
export const buildVantage = (dc: DriveContext) => build(dc, 'vantage_calls', '8026 Vantage', ['2ee8ef72-8afb-4c45-b4f0-0187ad7e1804', '2054d179-67dc-48de-b4b6-7ab4784f3b10']);
