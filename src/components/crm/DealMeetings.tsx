'use client';
// Logged meetings on a deal, each tagging the CONTACTS who attended (from the CRM
// contact list). Internal record-keeping only — contacts are never notified. In deal
// mode it's an editable log; in contact mode (clientId) it's a read-only reverse list
// of meetings that contact was part of.
import React, { useCallback, useEffect, useState } from 'react';
import { createClient as createBrowserClient } from '@/lib/supabase/client';
import Skeleton from '@/components/crm/Skeleton';
import MentionTextarea from '@/components/crm/MentionTextarea';
import type { TagListing } from '@/lib/listing-tags';
import TaggedText from '@/components/crm/TaggedText';

interface PickContact { id: string; first_name?: string; last_name?: string; business_name?: string; type?: string }
interface Attendee { id: string; name: string }
interface Meeting {
  id: string; deal_id: string; meeting_date: string; title: string | null; note: string | null;
  attendee_ids: string[]; attendees: Attendee[]; created_at: string;
  deal?: { id: string; property?: string; client?: string } | null;
}
interface Props {
  dealId?: string;
  clientId?: string;
  clients?: PickContact[];
  /** Properties for the # picker in the meeting note (silent tag). */
  listings?: TagListing[];
  onOpenListing?: (listingId: string) => void;
  authToken?: string;
  businessUnit?: string;
  showToast?: (m: string) => void;
}

const GOLD = '#c9922c';
const contactName = (c: PickContact) => c.business_name || `${c.first_name ?? ''} ${c.last_name ?? ''}`.trim() || 'Contact';
const fmtDate = (d: string) => new Date(d + 'T12:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
const todayISO = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

const chip: React.CSSProperties = { display: 'inline-flex', alignItems: 'center', gap: 5, background: 'var(--k-fffdf6)', border: '1px solid var(--k-f0e2c4)', color: 'var(--k-7a5410)', borderRadius: 20, padding: '3px 9px', fontSize: 12, fontWeight: 600, whiteSpace: 'nowrap' };

export default function DealMeetings({ dealId, clientId, clients = [], listings, onOpenListing, authToken, businessUnit, showToast }: Props) {
  const [meetings, setMeetings] = useState<Meeting[]>([]);
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState<'new' | string | null>(null);
  const [busy, setBusy] = useState(false);
  const authHeaders: Record<string, string> = authToken ? { Authorization: `Bearer ${authToken}` } : {};

  // form state
  const [date, setDate] = useState(todayISO());
  const [title, setTitle] = useState('');
  const [note, setNote] = useState('');
  const [attendees, setAttendees] = useState<Attendee[]>([]);
  const [search, setSearch] = useState('');
  // Optional, explicit: tagging stays silent unless this is ticked, then Google emails a real calendar invite.
  const [invite, setInvite] = useState(false);
  const [time, setTime] = useState('');
  const [location, setLocation] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    const q = dealId ? `deal_id=${dealId}` : `client_id=${clientId}`;
    try {
      const r = await fetch(`/api/crm/deal-meetings?${q}`, { headers: authHeaders });
      const j = await r.json();
      setMeetings(Array.isArray(j.meetings) ? j.meetings : []);
    } catch { setMeetings([]); }
    finally { setLoading(false); }
  }, [dealId, clientId]); // eslint-disable-line

  useEffect(() => { load(); }, [load]);

  function resetForm() { setDate(todayISO()); setTitle(''); setNote(''); setAttendees([]); setSearch(''); setInvite(false); setTime(''); setLocation(''); }
  function startNew() { resetForm(); setEditing('new'); }
  function startEdit(m: Meeting) {
    setDate(m.meeting_date); setTitle(m.title || ''); setNote(m.note || '');
    setAttendees(m.attendees || []); setSearch(''); setEditing(m.id);
  }

  async function save() {
    if (!title.trim() && !note.trim() && attendees.length === 0) { showToast?.('Write a note or tag someone first'); return; }
    setBusy(true);
    try {
      const body = { deal_id: dealId, meeting_date: date, title: title.trim() || null, note: note.trim() || null, attendee_ids: attendees.map(a => a.id) };
      const isNew = editing === 'new';
      const r = await fetch(`/api/crm/deal-meetings${isNew ? '' : `?id=${editing}`}`, {
        method: isNew ? 'POST' : 'PATCH',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify(body),
      });
      const j = await r.json();
      if (!r.ok) { showToast?.(j.error || 'Could not save'); return; }
      let inviteMsg = '';
      if (invite) inviteMsg = await sendInvite();
      setEditing(null); resetForm(); load();
      showToast?.(inviteMsg || (isNew ? 'Note saved ✓' : 'Note updated ✓'));
    } catch { showToast?.('Could not save'); }
    finally { setBusy(false); }
  }

  // Creates the event on the agent's Google Calendar with each tagged contact as a guest; Google emails them the invite.
  async function sendInvite(): Promise<string> {
    if (!time) return 'Note saved — pick a start time to send the invite';
    if (attendees.length === 0) return 'Note saved — tag who to invite';
    try {
      const sb = createBrowserClient();
      const { data: u } = await sb.auth.getUser();
      const { data: rows } = await sb.from('crm_clients').select('id, email').in('id', attendees.map(a => a.id));
      const emails = (rows ?? []).map(c => (c.email as string | null)?.trim()).filter((e): e is string => !!e);
      const missing = attendees.filter(a => !(rows ?? []).some(c => c.id === a.id && c.email)).map(a => a.name);
      if (!u.user || emails.length === 0) return `Note saved — no invite sent: ${missing.join(', ') || 'those contacts'} ha${missing.length === 1 ? 's' : 've'} no email`;
      const r = await fetch('/api/calendar/create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify({ userId: u.user.id, title: title.trim() || 'Meeting', due_date: date, start_time: time, location: location.trim() || undefined, notes: note.trim() || undefined, attendees: emails }),
      });
      const j = await r.json().catch(() => ({}));
      if (j?.error === 'scope_missing') return 'Note saved — reconnect Google in Settings to send calendar invites';
      if (!r.ok || !j?.success) return 'Note saved — calendar invite failed';
      return `Calendar invite sent to ${emails.length} ✓${missing.length ? ` (no email for ${missing.join(', ')})` : ''}`;
    } catch { return 'Note saved — calendar invite failed'; }
  }

  async function remove(id: string) {
    if (!window.confirm('Delete this note?')) return;
    const r = await fetch(`/api/crm/deal-meetings?id=${id}`, { method: 'DELETE', headers: authHeaders });
    if (r.ok) { setMeetings(ms => ms.filter(m => m.id !== id)); showToast?.('Note deleted'); }
    else showToast?.('Could not delete');
  }

  const selectedIds = new Set(attendees.map(a => a.id));
  const [remote, setRemote] = useState<PickContact[]>([]);
  const [searching, setSearching] = useState(false);
  useEffect(() => {
    const q = search.trim();
    if (q.length < 2) { setRemote([]); setSearching(false); return; }
    setSearching(true);
    let alive = true;
    const t = setTimeout(async () => {
      try {
        const sb = createBrowserClient();
        const like = `%${q.replace(/[%,]/g, '')}%`;
        const { data } = await sb.from('crm_clients')
          .select('id, first_name, last_name, business_name, type')
          .eq('business_unit', businessUnit)
          .or(`first_name.ilike.${like},last_name.ilike.${like},business_name.ilike.${like}`)
          .limit(10);
        if (alive) setRemote((data ?? []) as PickContact[]);
      } catch { if (alive) setRemote([]); }
      finally { if (alive) setSearching(false); }
    }, 220);
    return () => { alive = false; clearTimeout(t); };
  }, [search, businessUnit]);

  const matches = (() => {
    const q = search.trim().toLowerCase();
    if (!q) return [];
    const local = clients.filter(c => contactName(c).toLowerCase().includes(q));
    const byId = new Map<string, PickContact>();
    for (const c of [...local, ...remote]) if (!selectedIds.has(c.id)) byId.set(c.id, c);
    return Array.from(byId.values()).slice(0, 8);
  })();

  // Create a contact in the master list and tag it in one step, so someone who
  // isn't a contact yet is added ONCE and tagged — no duplicates.
  const createAndTag = async (name: string) => {
    const parts = name.trim().split(/\s+/).filter(Boolean);
    if (!parts.length) return;
    try {
      const res = await fetch('/api/crm/contacts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify({ first_name: parts[0], last_name: parts.slice(1).join(' ') || null, type: 'Other' }),
      });
      const j = await res.json();
      if (res.ok && j.contact) {
        const nm = j.contact.business_name || `${j.contact.first_name ?? ''} ${j.contact.last_name ?? ''}`.trim() || 'Contact';
        setAttendees(list => [...list, { id: j.contact.id as string, name: nm }]);
        setSearch('');
      } else { showToast?.('Could not create the contact'); }
    } catch { showToast?.('Could not create the contact'); }
  };

  const readOnly = !dealId; // contact mode

  return (
    <div style={{ fontFamily: "'DM Sans',sans-serif" }}>
      {!readOnly && (
        <div style={{ display: 'flex', alignItems: 'flex-start', gap: 14, marginBottom: 10 }}>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontSize: 13, fontWeight: 700, color: 'var(--k-374151)' }}>📝 Internal Notes</div>
            <div style={{ fontSize: 11.5, color: 'var(--k-9ca3af)', marginTop: 2 }}>Tag the contacts involved so the team can see who&rsquo;s in this deal. Tagging never notifies anyone unless you tick the calendar-invite box.</div>
          </div>
          {editing === null && (
            <button onClick={startNew} style={{ padding: '6px 12px', fontSize: 12.5, fontWeight: 700, background: GOLD, color: '#fff', border: 'none', borderRadius: 8, cursor: 'pointer', whiteSpace: 'nowrap' }}>＋ Add note</button>
          )}
        </div>
      )}

      {/* ── Log / edit form ── */}
      {!readOnly && editing !== null && (
        <div style={{ border: '1px solid #eef0f2', borderRadius: 12, padding: 14, marginBottom: 14, background: 'var(--k-fcfcfb)' }}>
          <label style={{ fontSize: 11, fontWeight: 700, color: 'var(--k-6b7280)', textTransform: 'uppercase', letterSpacing: 0.4 }}>Note</label>
          <MentionTextarea autoFocus className="crm-input" style={{ marginTop: 3, width: '100%', minHeight: 78, resize: 'vertical' }} profiles={[]} listings={listings} value={note} onChange={setNote} placeholder="What happened, what was decided, next steps… (# to tag a property)" />

          <label style={{ fontSize: 11, fontWeight: 700, color: 'var(--k-6b7280)', textTransform: 'uppercase', letterSpacing: 0.4, display: 'block', marginTop: 10 }}>Tag contacts in this deal</label>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, margin: '5px 0' }}>
            {attendees.map(a => (
              <span key={a.id} style={chip}>{a.name}<button onClick={() => setAttendees(list => list.filter(x => x.id !== a.id))} style={{ border: 'none', background: 'none', color: 'var(--k-b0873a)', cursor: 'pointer', fontSize: 13, lineHeight: 1, padding: 0 }}>✕</button></span>
            ))}
          </div>
          <div style={{ position: 'relative' }}>
            <input className="crm-input" style={{ width: '100%' }} value={search} onChange={e => setSearch(e.target.value)} placeholder="Type a contact's name to tag them…" />
            {search.trim().length > 0 && matches.length === 0 && (
              <div style={{ position: 'absolute', top: '100%', left: 0, right: 0, zIndex: 30, background: 'var(--k-fff)', border: '1px solid var(--k-e5e7eb)', borderRadius: 8, marginTop: 2, boxShadow: '0 6px 20px rgba(0,0,0,0.10)', overflow: 'hidden' }}>
                {searching || search.trim().length < 2 ? (
                  <div style={{ padding: '9px 12px', fontSize: 12.5, color: 'var(--k-9ca3af)' }}>Searching…</div>
                ) : (
                  <button onClick={() => createAndTag(search)}
                    style={{ display: 'block', width: '100%', textAlign: 'left', padding: '9px 12px', border: 'none', background: 'var(--k-fffdf6)', cursor: 'pointer', fontFamily: 'inherit', fontSize: 12.5, fontWeight: 700, color: 'var(--k-a06a12)' }}>
                    ＋ Add “{search.trim()}” as a new contact
                  </button>
                )}
              </div>
            )}
            {matches.length > 0 && (
              <div style={{ position: 'absolute', top: '100%', left: 0, right: 0, zIndex: 30, background: 'var(--k-fff)', border: '1px solid var(--k-e5e7eb)', borderRadius: 8, marginTop: 2, boxShadow: '0 6px 20px rgba(0,0,0,0.10)', maxHeight: 220, overflowY: 'auto' }}>
                {matches.map(c => (
                  <button key={c.id} onClick={() => { setAttendees(list => [...list, { id: c.id, name: contactName(c) }]); setSearch(''); }}
                    style={{ display: 'flex', width: '100%', textAlign: 'left', gap: 8, alignItems: 'center', padding: '8px 12px', border: 'none', background: 'var(--k-fff)', cursor: 'pointer', fontSize: 13 }}
                    onMouseEnter={e => (e.currentTarget.style.background = 'var(--k-faf7ef)')} onMouseLeave={e => (e.currentTarget.style.background = 'var(--k-fff)')}>
                    <span style={{ fontWeight: 600, color: 'var(--k-1a1a1a)' }}>{contactName(c)}</span>
                    {c.type && <span style={{ fontSize: 11, color: 'var(--k-9ca3af)' }}>{c.type}</span>}
                  </button>
                ))}
              </div>
            )}
          </div>
          <div style={{ fontSize: 11, color: 'var(--k-9ca3af)', marginTop: 4 }}>Internal only — tagged contacts aren&rsquo;t notified unless you tick the calendar invite. They&rsquo;ll see this deal listed on their contact record.</div>

          <div style={{ display: 'flex', gap: 10, marginTop: 12, flexWrap: 'wrap' }}>
            <div style={{ flex: '0 0 150px' }}>
              <label style={{ fontSize: 11, fontWeight: 700, color: 'var(--k-9ca3af)', textTransform: 'uppercase', letterSpacing: 0.4 }}>Date</label>
              <input type="date" className="crm-input" style={{ marginTop: 3, width: '100%' }} value={date} onChange={e => setDate(e.target.value)} />
            </div>
            <div style={{ flex: 1, minWidth: 180 }}>
              <label style={{ fontSize: 11, fontWeight: 700, color: 'var(--k-9ca3af)', textTransform: 'uppercase', letterSpacing: 0.4 }}>Title <span style={{ textTransform: 'none', fontWeight: 500 }}>(optional)</span></label>
              <input className="crm-input" style={{ marginTop: 3, width: '100%' }} value={title} onChange={e => setTitle(e.target.value)} placeholder="e.g. Site walk, call with lender" />
            </div>
          </div>

          <label style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 12, fontSize: 13, fontWeight: 700, color: 'var(--k-374151)', cursor: 'pointer' }}>
            <input type="checkbox" checked={invite} onChange={e => setInvite(e.target.checked)} /> 📅 Send a Google Calendar invite to the tagged contacts
          </label>
          {invite && (
            <div style={{ display: 'flex', gap: 10, marginTop: 8, flexWrap: 'wrap' }}>
              <div style={{ flex: '0 0 130px' }}>
                <label style={{ fontSize: 11, fontWeight: 700, color: 'var(--k-9ca3af)', textTransform: 'uppercase', letterSpacing: 0.4 }}>Start time</label>
                <input type="time" className="crm-input" style={{ marginTop: 3, width: '100%' }} value={time} onChange={e => setTime(e.target.value)} />
              </div>
              <div style={{ flex: 1, minWidth: 180 }}>
                <label style={{ fontSize: 11, fontWeight: 700, color: 'var(--k-9ca3af)', textTransform: 'uppercase', letterSpacing: 0.4 }}>Location <span style={{ textTransform: 'none', fontWeight: 500 }}>(optional)</span></label>
                <input className="crm-input" style={{ marginTop: 3, width: '100%' }} value={location} onChange={e => setLocation(e.target.value)} placeholder="Address or meeting spot" />
              </div>
              <div style={{ fontSize: 11, color: 'var(--k-9ca3af)', width: '100%' }}>Central time, 1 hour. Google emails each tagged contact (with an email on file) a real calendar invite from your calendar.</div>
            </div>
          )}

          <div style={{ display: 'flex', gap: 8, marginTop: 12 }}>
            <button onClick={save} disabled={busy} style={{ padding: '7px 16px', fontSize: 13, fontWeight: 700, background: GOLD, color: '#fff', border: 'none', borderRadius: 8, cursor: 'pointer', opacity: busy ? 0.6 : 1 }}>{busy ? 'Saving…' : invite ? (editing === 'new' ? 'Save + send invite' : 'Save + send invite') : (editing === 'new' ? 'Save note' : 'Save')}</button>
            <button onClick={() => { setEditing(null); resetForm(); }} style={{ padding: '7px 14px', fontSize: 13, fontWeight: 700, background: 'var(--k-fff)', color: 'var(--k-374151)', border: '1px solid var(--k-e5e7eb)', borderRadius: 8, cursor: 'pointer' }}>Cancel</button>
          </div>
        </div>
      )}

      {/* ── Meeting list ── */}
      {loading ? <Skeleton rows={4} />
        : meetings.length === 0 ? <div style={{ fontSize: 13, color: 'var(--k-9ca3af)', padding: '6px 0' }}>{readOnly ? 'Not tagged in any deal notes yet.' : 'No notes yet — add one and tag who\u2019s involved.'}</div>
        : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            {meetings.map(m => (
              <div key={m.id} style={{ border: '1px solid #eef0f2', borderRadius: 12, padding: '11px 14px', background: 'var(--k-fff)' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: m.note || m.attendees.length ? 6 : 0 }}>
                  <span style={{ fontSize: 15 }}>📝</span>
                  {readOnly && m.deal && <span style={{ fontSize: 12.5, fontWeight: 800, color: 'var(--k-a06a12)', background: 'var(--k-fdf6e9)', border: '1px solid var(--k-f0e2c4)', borderRadius: 6, padding: '2px 8px' }}>{m.deal.property || m.deal.client}</span>}
                  <span style={{ fontSize: 12.5, fontWeight: 700, color: 'var(--k-6b7280)' }}>{fmtDate(m.meeting_date)}</span>
                  {m.title && <span style={{ fontSize: 13.5, fontWeight: 700, color: 'var(--k-1a1a1a)' }}>· {m.title}</span>}
                  <span style={{ flex: 1 }} />
                  {!readOnly && (
                    <>
                      <button onClick={() => startEdit(m)} title="Edit" style={{ fontSize: 12, fontWeight: 700, color: 'var(--k-a06a12)', background: 'var(--k-fff)', border: '1px solid var(--k-f0e2c4)', borderRadius: 6, padding: '3px 8px', cursor: 'pointer' }}>Edit</button>
                      <button onClick={() => remove(m.id)} title="Delete" style={{ fontSize: 12, fontWeight: 700, color: 'var(--k-dc2626)', background: 'var(--k-fff)', border: '1px solid var(--k-fecaca)', borderRadius: 6, padding: '3px 8px', cursor: 'pointer' }}>✕</button>
                    </>
                  )}
                </div>
                {m.note && <div className="crm-allow-copy" style={{ fontSize: 13, color: 'var(--k-374151)', whiteSpace: 'pre-wrap', marginBottom: m.attendees.length ? 8 : 0 }}><TaggedText text={m.note} listings={listings ?? []} onOpen={onOpenListing} /></div>}
                {m.attendees.length > 0 && (
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
                    <span style={{ fontSize: 12, color: 'var(--k-9ca3af)', fontWeight: 600 }}>👥</span>
                    {m.attendees.map(a => <span key={a.id} style={chip}>{a.name}</span>)}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
    </div>
  );
}
