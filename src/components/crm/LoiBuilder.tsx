'use client';
// On-document editor for CRECO's letter-style Letters of Intent (Purchase and
// Lease). The agent edits the letter directly on a page-styled replica (letterhead,
// terms, sign-off, acceptance blocks) — add/remove/reorder term rows in place — so it
// reads like the real document. The same edits drive LoiPurchaseData; on save,
// loi-doc regenerates the exact branded PDF and writes { filled_path,
// values: sigFields, builder_data } to crm_form_submissions, so the e-sign flow is
// unchanged. Which document it is comes from the LoiSpec prop.
import React, { useEffect, useRef, useState } from 'react';
import { SIGN_OFF_COMPANY, signOffPhoneLine,
  renderLoi, LOI_PURCHASE_SPEC,
  type LoiPurchaseData, type LoiTermRow, type LoiSeller, type LoiSpec,
} from '@/lib/loi-doc';
import { leaseSpec, exhibitLetter, TENANTREP_INTRO } from '@/lib/loi-spec';
import RichText, { RtFormatButtons } from '@/components/crm/RichText';
import EmailDocDialog from '@/components/crm/EmailDocDialog';
import { setOpenDoc, DOC_UPDATED_EVENT } from '@/lib/open-doc';
import { useLiveLoi } from '@/components/crm/forms/useLiveLoi';

interface Prefill {
  agentName?: string; agentEmail?: string; agentPhone?: string;
  propertyAddress?: string; purchaser?: string; sellerName?: string;
}
interface Props {
  formId: string;
  name: string;
  spec?: LoiSpec;
  submissionId?: string;
  listingId?: string;
  dealId?: string;
  /** Offer a "link to a deal" picker (the library launcher, where no deal is implied). */
  deals?: { id: string; client?: string; property?: string }[];
  businessUnit: string;
  authToken?: string;
  prefill?: Prefill;
  onToast: (m: string) => void;
  onClose: () => void;
  onSaved: () => void;
}

// Letterhead constants mirrored from loi-purchase-doc / branding for the replica.
const HEAD_CONTACT = '8000 Fair Oaks Pkwy, Suite 100, Fair Oaks Ranch, TX 78015      •      (210) 817-3443      •      crecotx.com';
const FOOT_TAG = 'Where your real estate ventures find the support they deserve';
const FOOT_CONTACT = '8000 Fair Oaks Pkwy, Suite 100, Fair Oaks Ranch, TX 78015   |   (210) 817-3443   |   info@crecotx.com   |   crecotx.com';
let _tid = 0;
// While a letter is shared live, two people can add a row in the same instant — a random suffix keeps their ids apart.
let _liveTid = false;
const newId = () => (_liveTid ? `t${++_tid}x${Math.random().toString(36).slice(2, 6)}` : `t${++_tid}`);
/** Marks a field so the live editor knows which one a person is in (and can reserve it for them). */
function Lk({ k, children }: { k: string; children: React.ReactNode }) { return <div data-lk={k} style={{ display: 'contents' }}>{children}</div>; }
const lkOf = (el: EventTarget | null) => ((el as HTMLElement | null)?.closest?.('[data-lk]')?.getAttribute('data-lk')) ?? null;
const LK_LABEL: Record<string, string> = { loiDate: 'the date', addresseeName: 'the addressee', addresseeAddr1: 'the addressee', addresseeAddr2: 'the addressee', reLine: 'the Re: line', subtitle: 'the subtitle', intro: 'the intro', additionalTerms: 'Other Stipulations', agentName: 'the sign-off', agentEmail: 'the sign-off', agentPhone: 'the sign-off' };

function bytesToBase64(bytes: Uint8Array): string {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) bin += String.fromCharCode(...Array.from(bytes.subarray(i, i + chunk)));
  return btoa(bin);
}

function seedData(spec: LoiSpec, prefill?: Prefill): LoiPurchaseData {
  const terms: LoiTermRow[] = spec.defaultTerms.map(t => {
    let value = t.value;
    // Purchase names the parties in rows; the lease letter names the tenant instead.
    if ((t.label === 'Purchaser:' || t.label === 'Tenant:') && prefill?.purchaser) value = prefill.purchaser;
    if ((t.label === 'Seller:' || t.label === 'Landlord:') && prefill?.sellerName) value = prefill.sellerName;
    if ((t.label === 'Property:' || t.label === 'Premises:') && prefill?.propertyAddress && !t.value) value = prefill.propertyAddress;
    return { id: newId(), label: t.label, value };
  });
  // A landlord-side letter (spec.addressee 'tenant') is written TO the tenant, who
  // also countersigns; every other LOI is addressed to and accepted by the owner.
  const addressee = spec.addressee === 'tenant' ? (prefill?.purchaser || '') : (prefill?.sellerName || '');
  return {
    loiDate: new Date().toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' }),
    addresseeName: addressee,
    addresseeAddr1: '',
    addresseeAddr2: '',
    reLine: prefill?.propertyAddress ? `${spec.title} - ${prefill.propertyAddress}` : spec.title,
    terms,
    additionalTerms: '',
    agentName: prefill?.agentName || '',
    agentEmail: prefill?.agentEmail || '',
    agentPhone: prefill?.agentPhone || '',
    sellers: [{ entity: addressee, signatory: '' }],
  };
}

// Drop recovered values into a row's successive ____ blanks, left to right. Used by
// the lease templates, whose blanks sat inside standard sentences.
function fillBlanks(template: string, values: string[]): string {
  let i = 0;
  const out = template.replace(/_{3,}/g, m => (i < values.length && values[i] ? values[i++] : (i++, m)));
  // A row with no blanks at all (e.g. a bare date row) just takes the first value.
  return /_{3,}/.test(template) ? out : (values.find(Boolean) || template);
}

// Recover an LOI that was filled in the OLD overlay editor (submission.values keyed by
// field_key, one field per wrapped line) into the builder's term model — so re-opening
// such a doc shows what the agent already entered instead of blank defaults.
function reconstructFromOverlay(values: unknown, base: LoiPurchaseData, spec: LoiSpec): LoiPurchaseData | null {
  if (!Array.isArray(values) || !values.length) return null;
  const arr = values as Array<{ fieldKey?: string; type?: string; value?: string }>;
  if (!arr.some(v => v.fieldKey)) return null;   // builder submissions store sig fields (no fieldKey)
  const byKey: Record<string, Array<{ line: number; value: string }>> = {};
  for (const v of arr) {
    if (!v.fieldKey || (v.type && v.type !== 'text')) continue;
    const m = String(v.fieldKey).match(/^(.*?)(?:_l(\d+))?$/);
    const bk = m?.[1] ?? v.fieldKey;
    const line = m?.[2] ? parseInt(m[2], 10) : 0;
    (byKey[bk] ||= []).push({ line, value: v.value || '' });
  }
  const has = (k: string) => k in byKey;
  const get = (k?: string) => !k ? '' : (byKey[k] || []).sort((a, b) => a.line - b.line).map(x => x.value).filter(Boolean).join(' ').trim();
  const keys = spec.overlayKeys;
  if (!Object.values(keys).flat().some(k => has(k))) return null;   // not a recoverable overlay LOI
  // Start from the STANDARD term list — so any newer standard row the old form lacked
  // still appears — and fill each with the agent's recovered value where the old form
  // carried that field.
  const terms = base.terms.map(t => {
    const ks = keys[t.label];
    if (!ks || !ks.some(has)) return { id: newId(), label: t.label, value: t.value };
    const vals = ks.map(get);
    return {
      id: newId(), label: t.label,
      value: spec.overlayFill === 'replace' ? (vals.find(Boolean) || t.value) : fillBlanks(t.value, vals),
    };
  });
  const meta = spec.overlayMeta;
  const p2e = get(meta.party2Entity), p2s = get(meta.party2Signatory);
  const reLine = get(meta.reLine);
  return {
    ...base,
    loiDate: get(meta.date) || base.loiDate,
    addresseeName: has(meta.addresseeName ?? '') ? get(meta.addresseeName) : base.addresseeName,
    addresseeAddr1: has(meta.addresseeAddr1 ?? '') ? get(meta.addresseeAddr1) : base.addresseeAddr1,
    addresseeAddr2: has(meta.addresseeAddr2 ?? '') ? get(meta.addresseeAddr2) : base.addresseeAddr2,
    // The lease template had no Re: field — it carried the address, so title it.
    reLine: reLine ? (spec.overlayFill === 'blanks' ? `${spec.title} - ${reLine}` : reLine) : base.reLine,
    terms,
    agentName: get(meta.agentName) || base.agentName,
    agentEmail: get(meta.agentEmail) || base.agentEmail,
    agentPhone: get(meta.agentPhone) || base.agentPhone,
    sellers: [{ entity: get(meta.party1Entity), signatory: get(meta.party1Signatory) }, ...(p2e || p2s ? [{ entity: p2e, signatory: p2s }] : [])],
  };
}

export default function LoiBuilder({ formId, spec: specProp = LOI_PURCHASE_SPEC, submissionId, listingId, dealId, deals, businessUnit, authToken, prefill, onToast, onClose, onSaved }: Props) {
  // A doc remembers the layout variant it was built with (builder_data.variant), so a
  // tenant-rep LOI re-opens as one even when it's filed under the generic lease form.
  const [variant, setVariant] = useState<LoiPurchaseData['variant']>(undefined);
  const spec: LoiSpec = variant === 'tenantrep' ? leaseSpec('tenantrep') : specProp;
  const [data, setData] = useState<LoiPurchaseData>(() => seedData(specProp, prefill));
  const [savedId, setSavedId] = useState<string | undefined>(submissionId);
  const [emailDocId, setEmailDocId] = useState<string | null>(null);
  const [dealSel, setDealSel] = useState<string>(dealId ?? '');
  const [loading, setLoading] = useState(!!submissionId);
  const [busy, setBusy] = useState(false);
  const [edits, setEdits] = useState<{ id: string; summary: string; editor: string; created_at: string }[]>([]);
  const [showHistory, setShowHistory] = useState(false);
  const logoRef = useRef<Uint8Array | null>(null);
  const authHeaders: Record<string, string> = authToken ? { Authorization: `Bearer ${authToken}` } : {};
  // Live edits from the Copilot. `syncedRef` is the letter as last loaded/saved, so we can tell
  // whether the agent has unsaved typing before replacing what is on screen.
  const syncedRef = useRef<string>('');
  const dataRef = useRef(data);
  dataRef.current = data;
  // Live co-editing: everyone with this saved letter open shares the terms and fields (see forms/useLiveLoi). Saving stays explicit.
  const [liveSel, setLiveSel] = useState<string | null>(null);
  const live = useLiveLoi({ submissionId: savedId, enabled: !!savedId && !loading, data, setData, selected: liveSel });
  _liveTid = live.status !== 'off';
  const onLkFocus = (e: React.FocusEvent) => setLiveSel(lkOf(e.target));
  const onLkBlur = (e: React.FocusEvent) => setLiveSel(lkOf(e.relatedTarget));
  const toastRef = useRef(onToast);
  toastRef.current = onToast;
  useEffect(() => {
    if (!savedId) return;
    setOpenDoc({ submissionId: savedId, title: spec.title, kind: 'loi' });
    return () => setOpenDoc(null);
  }, [savedId, spec.title]);
  useEffect(() => {
    if (!savedId) return;
    const onUpdated = async (e: Event) => {
      if ((e as CustomEvent).detail?.submissionId !== savedId) return;
      if (JSON.stringify(dataRef.current) !== syncedRef.current) {
        toastRef.current('✨ Copilot edited this letter, but you have unsaved changes here — save or close, then reopen it to see them.');
        return;
      }
      try {
        const r = await fetch(`/api/crm/form-submissions/${savedId}`, { headers: authHeaders });
        const j = await r.json();
        const bd = j?.submission?.builder_data;
        if (bd && Array.isArray(bd.terms)) {
          const loaded = {
            ...dataRef.current, ...bd,
            terms: bd.terms.map((t: LoiTermRow) => ({ id: t.id || newId(), label: t.label || '', value: t.value || '' })),
            sellers: bd.sellers?.length ? bd.sellers : [{ entity: '', signatory: '' }],
          };
          setData(loaded);
          syncedRef.current = JSON.stringify(loaded);
          if (Array.isArray(j?.edits)) setEdits(j.edits);
          toastRef.current('✨ Copilot updated this letter');
        }
      } catch { /* the next open will show it */ }
    };
    window.addEventListener(DOC_UPDATED_EVENT, onUpdated);
    return () => window.removeEventListener(DOC_UPDATED_EVENT, onUpdated);
  }, [savedId]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!submissionId) return;
    let cancelled = false;
    (async () => {
      try {
        const r = await fetch(`/api/crm/form-submissions/${submissionId}`, { headers: authHeaders });
        const j = await r.json();
        if (cancelled) return;
        const bd = j?.submission?.builder_data;
        if (bd && Array.isArray(bd.terms)) {
          if (bd.variant === 'tenantrep') setVariant('tenantrep');
          const loaded = {
            ...seedData(spec, prefill), ...bd,
            terms: bd.terms.map((t: LoiTermRow) => ({ id: t.id || newId(), label: t.label || '', value: t.value || '' })),
            sellers: bd.sellers?.length ? bd.sellers : [{ entity: '', signatory: '' }],
          };
          setData(loaded);
          syncedRef.current = JSON.stringify(loaded);
        } else {
          // No builder_data — recover values from a doc filled in the old overlay editor.
          const recon = reconstructFromOverlay(j?.submission?.values, seedData(spec, prefill), spec);
          if (recon) setData(recon);
        }
        if (!cancelled) setEdits(Array.isArray(j?.edits) ? j.edits : []);
      } catch { /* fall back to seeded defaults */ }
      finally { if (!cancelled) setLoading(false); }
    })();
    return () => { cancelled = true; };
  }, [submissionId]); // eslint-disable-line

  const patch = (p: Partial<LoiPurchaseData>) => setData(d => ({ ...d, ...p }));
  const setTerm = (i: number, p: Partial<LoiTermRow>) => setData(d => ({ ...d, terms: d.terms.map((t, k) => k === i ? { ...t, ...p } : t) }));
  const removeTerm = (i: number) => setData(d => ({ ...d, terms: d.terms.filter((_, k) => k !== i) }));
  const addTermAfter = (i: number) => setData(d => { const t = [...d.terms]; t.splice(i + 1, 0, { id: newId(), label: '', value: '' }); return { ...d, terms: t }; });
  const moveTerm = (i: number, dir: -1 | 1) => setData(d => { const j = i + dir; if (j < 0 || j >= d.terms.length) return d; const t = [...d.terms]; [t[i], t[j]] = [t[j], t[i]]; return { ...d, terms: t }; });
  const setSeller = (i: number, p: Partial<LoiSeller>) => setData(d => ({ ...d, sellers: d.sellers.map((s, k) => k === i ? { ...s, ...p } : s) }));
  const setSellerCount = (n: 1 | 2) => setData(d => n === 1
    ? { ...d, sellers: [d.sellers[0] || { entity: '', signatory: '' }] }
    : { ...d, sellers: [d.sellers[0] || { entity: '', signatory: '' }, d.sellers[1] || { entity: '', signatory: '' }] });

  const exhibitRef = useRef<Uint8Array | null>(null);
  async function getExhibit(): Promise<Uint8Array | undefined> {
    if (!spec.exhibit) return undefined;
    if (!exhibitRef.current) { const buf = await fetch(spec.exhibit.imagePath).then(r => r.arrayBuffer()); exhibitRef.current = new Uint8Array(buf); }
    return exhibitRef.current;
  }

  // Exhibits attached to this letter (by the Copilot or earlier): fetched through short-lived signed links so the
  // combined PDF can be rebuilt here exactly as the server builds it. An exhibit that can't be fetched fails the
  // save loudly — saving a letter that silently dropped its exhibit would be worse.
  async function getExhibitFiles(): Promise<Map<string, Uint8Array>> {
    const files = new Map<string, Uint8Array>();
    for (const ex of data.exhibits ?? []) {
      if (!savedId) throw new Error('exhibit before save');
      const r = await fetch(`/api/crm/loi-exhibits?submission_id=${savedId}&id=${ex.id}`, { headers: authHeaders });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || !j.url) throw new Error(`Couldn't open exhibit “${ex.title}”`);
      const buf = await fetch(j.url).then(x => { if (!x.ok) throw new Error(`Couldn't load exhibit “${ex.title}”`); return x.arrayBuffer(); });
      files.set(ex.id, new Uint8Array(buf));
    }
    return files;
  }

  async function getLogo(): Promise<Uint8Array> {
    if (!logoRef.current) { const buf = await fetch('/creco-letterhead-logo.png').then(r => r.arrayBuffer()); logoRef.current = new Uint8Array(buf); }
    return logoRef.current;
  }

  async function save(closeAfter: boolean): Promise<string | null> {
    if (!data.terms.some(t => t.value.trim() || t.label.trim())) { onToast('Add at least one term'); return null; }
    setBusy(true);
    try {
      const { pdfBytes, sigFields } = await renderLoi(data, await getLogo(), spec, await getExhibit(), await getExhibitFiles());
      const res = await fetch('/api/crm/form-submissions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify({
          // relink_deal only when the agent changed the picker, so a re-save never
          // detaches a doc from the deal it was filed on.
          form_id: formId, deal_id: dealSel || null, relink_deal: dealSel !== (dealId ?? ''), listing_id: listingId || null,
          business_unit: businessUnit, title: spec.title,
          values: sigFields, builder_data: variant ? { ...data, variant } : data, pdfBase64: bytesToBase64(pdfBytes), submission_id: savedId,
        }),
      });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) { onToast(j.error || 'Save failed'); return null; }
      const id = (j.submission?.id as string | undefined) ?? savedId;
      if (id) setSavedId(id);
      syncedRef.current = JSON.stringify(data);
      onSaved();
      if (closeAfter) { onClose(); return id ?? null; }
      onToast(dealSel ? '✓ Saved to the deal' : listingId ? '✓ Saved to the property' : 'Saved ✓');
      if (id) {
        fetch(`/api/crm/form-submissions/${id}`, { headers: authHeaders }).then(r => r.json())
          .then(h => { if (Array.isArray(h?.edits)) setEdits(h.edits); }).catch(() => {});
      }
      return id ?? null;
    } catch (e) { console.error(e); onToast(e instanceof Error && /exhibit/i.test(e.message) ? e.message : 'Save failed'); return null; }
    finally { setBusy(false); }
  }

  // Save the current text, then open the "Email as attachment" dialog on the saved PDF.
  async function saveAndEmail() { const id = await save(false); if (id) setEmailDocId(id); }

  const twoSellers = data.sellers.length > 1;
  const SIGLINE: React.CSSProperties = { flex: 1, borderBottom: '1px solid #9ca3af', height: 15, marginLeft: 8 };
  const ctrlBtn: React.CSSProperties = { fontSize: 13, fontWeight: 800, lineHeight: 1, color: '#8a6d3b', background: '#fbf6e9', border: '1px solid #e6d3a2', borderRadius: 5, cursor: 'pointer', padding: '3px 5px' };

  return (
    <div style={{ position: 'fixed', inset: 0, background: 'rgba(15,18,20,0.6)', zIndex: 1000, display: 'flex', flexDirection: 'column' }}>
      <style>{`
        .loi-ef { transition: background .12s, box-shadow .12s; border-radius: 3px; }
        .loi-ef:hover { background: #f5f5f3; }
        .loi-ef:focus { background: #fff8e6; box-shadow: inset 0 0 0 1px #ecd9a8; }
        .loi-ef::placeholder { color: #b9bcc2; font-style: italic; }
        .loi-row .loi-gutter { opacity: 0.65; transition: opacity .12s; }
        .loi-row:hover .loi-gutter { opacity: 1; }
        .loi-ctrl:hover { background: #efe4c6 !important; border-color: #d9c085 !important; color: #7a5410 !important; }
      `}</style>
      {/* A field a teammate is in right now: outlined in their colour and click-locked for everyone else. Keys and colours come from other
          people's tabs, so only plain characters are allowed into the stylesheet. */}
      {live.lockedKeys.length > 0 && (
        <style>{live.lockedKeys.filter(p => p.sel && /^[\w:-]+$/.test(p.sel) && /^#[0-9a-f]{6}$/i.test(p.color))
          .map(p => `[data-lk="${p.sel}"] .rte{outline:2px solid ${p.color} !important;background:${p.color}18;pointer-events:none}`).join('\n')}</style>
      )}

      {/* Toolbar */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '11px 18px', background: '#fff', borderBottom: '1px solid #eef0f2', fontFamily: "'DM Sans',sans-serif" }}>
        <div style={{ flex: 1 }}>
          <div style={{ fontSize: 15, fontWeight: 800, color: '#1a1a1a' }}>{spec.title}</div>
          <div style={{ fontSize: 12, color: '#9ca3af' }}>Edit on the letter · hover a term for ↑ ↓ ＋ ✕ · select text to <b>bold</b>/<i>italic</i> (⌘B / ⌘I)</div>
        </div>
        {live.status !== 'off' && (
          <span title={live.status === 'live' ? 'Live — everyone with this letter open sees changes as they are made. Nothing is saved until someone clicks Save.' : live.status === 'denied' ? 'Live editing is not available for you on this letter' : 'Connecting…'}
            style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, fontWeight: 600, color: '#6b7280', flexShrink: 0 }}>
            <span style={{ width: 8, height: 8, borderRadius: '50%', background: live.status === 'live' ? '#16a34a' : live.status === 'connecting' ? '#d97706' : '#dc2626' }} />
            {live.status === 'live' ? (live.peers.length ? `Live · ${live.peers.length + 1} here` : 'Live') : live.status === 'denied' ? 'Not live' : 'Connecting…'}
            {live.peers.slice(0, 4).map((p, i) => (
              <span key={p.clientId} title={p.name} style={{ width: 22, height: 22, borderRadius: '50%', background: p.color, color: '#fff', fontSize: 10.5, fontWeight: 700, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', marginLeft: i ? -8 : 0, border: '2px solid #fff' }}>{p.name.slice(0, 1).toUpperCase()}</span>
            ))}
            {live.lockedKeys.slice(0, 2).map(p => {
              const k = p.sel as string;
              const what = k.startsWith('t:') ? (data.terms.find(t => t.id === k.split(':')[1])?.label.replace(/\*|:$/g, '').trim() || 'a term') : k.startsWith('seller:') ? 'the acceptance block' : LK_LABEL[k] ?? 'a field';
              return <span key={p.clientId} style={{ color: p.color, fontWeight: 700 }}>{p.name.split(' ')[0]} is editing {what}</span>;
            })}
          </span>
        )}
        <RtFormatButtons />
        <div style={{ width: 1, height: 26, background: '#eef0f2' }} />
        {savedId && <button onClick={() => setShowHistory(true)} title="Edit history — who changed what" style={{ padding: '8px 12px', fontSize: 13, fontWeight: 700, color: '#6b7280', background: '#fff', border: '1px solid #e5e7eb', borderRadius: 8, cursor: 'pointer' }}>🕘 History{edits.length ? ` (${edits.length})` : ''}</button>}
        {!listingId && deals && deals.length > 0 && (
          <select value={dealSel} onChange={e => setDealSel(e.target.value)} title="Link this document to a deal"
            style={{ padding: '8px 10px', fontSize: 13, borderRadius: 8, border: '1px solid #e5e7eb', background: '#fff', color: '#374151', maxWidth: 230 }}>
            <option value="">— Link to a deal —</option>
            {deals.map(d => <option key={d.id} value={d.id}>{[d.client, d.property].filter(Boolean).join(' · ') || 'Deal'}</option>)}
          </select>
        )}
        <button onClick={saveAndEmail} disabled={busy} title="Save, then email the PDF as an attachment" style={{ padding: '8px 14px', fontSize: 13, fontWeight: 700, color: '#a06a12', background: '#fff', border: '1px solid #f0e2c4', borderRadius: 8, cursor: 'pointer' }}>✉ Email</button>
        <button onClick={() => save(false)} disabled={busy} style={{ padding: '8px 14px', fontSize: 13, fontWeight: 700, color: '#374151', background: '#fff', border: '1px solid #e5e7eb', borderRadius: 8, cursor: 'pointer' }}>Save</button>
        <button onClick={() => save(true)} disabled={busy} style={{ padding: '8px 16px', fontSize: 13, fontWeight: 800, color: '#fff', background: '#c9922c', border: 'none', borderRadius: 8, cursor: 'pointer', opacity: busy ? 0.6 : 1 }}>{busy ? 'Saving…' : 'Save & close'}</button>
        <button onClick={onClose} style={{ padding: '8px 10px', fontSize: 16, color: '#9ca3af', background: 'none', border: 'none', cursor: 'pointer' }}>✕</button>
      </div>

      {/* The page */}
      <div style={{ flex: 1, overflowY: 'auto', background: '#e9ebee', padding: '26px 16px' }}>
        {loading ? <div style={{ textAlign: 'center', color: '#6b7280', fontFamily: "'DM Sans',sans-serif", marginTop: 40 }}>Loading…</div> : (
          <div onFocusCapture={onLkFocus} onBlurCapture={onLkBlur} style={{ width: 816, maxWidth: '100%', margin: '0 auto', background: '#fff', boxShadow: '0 2px 18px rgba(0,0,0,0.16)', padding: '46px 92px 40px', fontFamily: 'Georgia, "Times New Roman", serif', color: '#16181c', fontSize: 14, lineHeight: 1.34, boxSizing: 'border-box' }}>
            {/* Letterhead */}
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src="/creco-letterhead-logo.png" alt="CRECO" style={{ display: 'block', width: 300, maxWidth: '70%', margin: '0 auto 8px' }} />
            <div style={{ textAlign: 'center', fontSize: 10.5, color: '#57595e', marginBottom: 6 }}>{HEAD_CONTACT}</div>
            <div style={{ borderBottom: '3px solid #1c1c1f', marginBottom: 22 }} />

            {/* Date / addressee / re */}
            <div data-lk="loiDate" style={{ marginBottom: 16, maxWidth: 240 }}><RichText value={data.loiDate} onChange={v => patch({ loiDate: v })} placeholder="Date" /></div>
            <div style={{ marginBottom: 14, maxWidth: 360 }}>
              <Lk k="addresseeName"><RichText value={data.addresseeName} onChange={v => patch({ addresseeName: v })} placeholder={`Addressee name (${spec.partyNoun.toLowerCase()})`} /></Lk>
              <Lk k="addresseeAddr1"><RichText value={data.addresseeAddr1} onChange={v => patch({ addresseeAddr1: v })} placeholder="Street address" /></Lk>
              <Lk k="addresseeAddr2"><RichText value={data.addresseeAddr2} onChange={v => patch({ addresseeAddr2: v })} placeholder="City, State ZIP" /></Lk>
            </div>
            <div style={{ display: 'flex', marginBottom: 20 }}>
              <span style={{ fontWeight: 700, flex: '0 0 30px' }}>Re:</span>
              <div data-lk="reLine" style={{ flex: 1 }}><RichText value={data.reLine} onChange={v => patch({ reLine: v })} placeholder="Re: line" /></div>
            </div>

            <div style={{ textAlign: 'center', fontSize: 20, fontWeight: 700, margin: '0 0 16px' }}>{spec.title}</div>
            {variant === 'tenantrep' && (
              <>
                <div data-lk="subtitle" style={{ maxWidth: 420, margin: '-8px auto 14px', textAlign: 'center' }}>
                  <RichText value={data.subtitle ?? ''} onChange={v => patch({ subtitle: v })} placeholder="Building address (shown under the title)" />
                </div>
                <div style={{ marginBottom: 6 }}>Dear Sir or Madam,</div>
                <div style={{ marginBottom: 14 }}>
                  <Lk k="intro"><RichText value={data.intro ?? TENANTREP_INTRO} onChange={v => patch({ intro: v })} placeholder="On behalf of our client…" /></Lk>
                </div>
              </>
            )}

            {/* Terms */}
            {data.terms.map((t, i) => (
              <div key={t.id} className="loi-row" style={{ display: 'flex', gap: 10, alignItems: 'flex-start', marginBottom: 6, position: 'relative' }}>
                <div className="loi-gutter" style={{ position: 'absolute', left: -60, top: 1, display: 'flex', gap: 3, fontFamily: "'DM Sans',sans-serif" }} title="Reorder this term">
                  <button className="loi-ctrl" title="Move term up" onClick={() => moveTerm(i, -1)} disabled={i === 0} style={{ ...ctrlBtn, opacity: i === 0 ? 0.3 : 1 }}>↑</button>
                  <button className="loi-ctrl" title="Move term down" onClick={() => moveTerm(i, 1)} disabled={i === data.terms.length - 1} style={{ ...ctrlBtn, opacity: i === data.terms.length - 1 ? 0.3 : 1 }}>↓</button>
                </div>
                <div data-lk={`t:${t.id}:label`} style={{ flex: '0 0 150px', minWidth: 0 }}><RichText bold value={t.label} onChange={v => setTerm(i, { label: v })} placeholder="Label" /></div>
                <div data-lk={`t:${t.id}:value`} style={{ flex: 1, minWidth: 0 }}><RichText value={t.value} onChange={v => setTerm(i, { value: v })} placeholder="Value" /></div>
                <div className="loi-gutter" style={{ display: 'flex', gap: 3, paddingTop: 1, fontFamily: "'DM Sans',sans-serif" }}>
                  <button title="Add row below" onClick={() => addTermAfter(i)} style={{ ...ctrlBtn, color: '#a06a12' }}>＋</button>
                  <button title="Remove row" onClick={() => removeTerm(i)} style={{ ...ctrlBtn, color: '#dc2626' }}>✕</button>
                </div>
              </div>
            ))}
            <button onClick={() => addTermAfter(data.terms.length - 1)} style={{ fontFamily: "'DM Sans',sans-serif", fontSize: 12, fontWeight: 700, color: '#a06a12', background: '#fffdf6', border: '1px dashed #e6d3a2', borderRadius: 7, padding: '4px 12px', cursor: 'pointer', margin: '4px 0 14px' }}>＋ Add term</button>

            {/* Other Stipulations */}
            <div style={{ marginBottom: 18 }}>
              <div style={{ fontWeight: 700, marginBottom: 2 }}>Other Stipulations:</div>
              <Lk k="additionalTerms"><RichText multiline value={data.additionalTerms} onChange={v => patch({ additionalTerms: v })} placeholder="Any additional terms that don’t fit the rows above…" /></Lk>
            </div>

            {/* Boilerplate */}
            {spec.boilerplate.map((p, i) => <p key={i} style={{ margin: '0 0 10px' }}>{p}</p>)}

            {/* Sign-off */}
            <div style={{ margin: '18px 0 6px' }}>Sincerely,</div>
            {/* Name, company, phones, email: the same order the PDF prints. The office line is added for you. */}
            <div style={{ margin: '20px 0 16px', maxWidth: 360 }}>
              <div style={{ fontWeight: 700 }}><Lk k="agentName"><RichText value={data.agentName} onChange={v => patch({ agentName: v })} placeholder="Your name" /></Lk></div>
              <div>{SIGN_OFF_COMPANY}</div>
              <Lk k="agentPhone"><RichText value={data.agentPhone} onChange={v => patch({ agentPhone: v })} placeholder="Your cell phone" /></Lk>
              <div style={{ fontSize: '.9em', color: '#6b7280' }}>Prints as: {signOffPhoneLine(data.agentPhone)}</div>
              <Lk k="agentEmail"><RichText value={data.agentEmail} onChange={v => patch({ agentEmail: v })} placeholder="Your email" /></Lk>
            </div>
            <div style={{ borderTop: '1px solid #d1d5db', marginBottom: 16 }} />

            {/* Seller acceptance */}
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 8 }}>
              <span style={{ fontFamily: "'DM Sans',sans-serif", fontSize: 11.5, color: '#6b7280' }}>Who signs:</span>
              <div style={{ display: 'flex', gap: 5, fontFamily: "'DM Sans',sans-serif" }}>
                <button onClick={() => setSellerCount(1)} style={{ fontSize: 11.5, fontWeight: 700, color: twoSellers ? '#9ca3af' : '#fff', background: twoSellers ? '#fff' : '#c9922c', border: '1px solid ' + (twoSellers ? '#e5e7eb' : '#c9922c'), borderRadius: 6, padding: '3px 9px', cursor: 'pointer' }}>1 signer</button>
                <button onClick={() => setSellerCount(2)} style={{ fontSize: 11.5, fontWeight: 700, color: twoSellers ? '#fff' : '#9ca3af', background: twoSellers ? '#c9922c' : '#fff', border: '1px solid ' + (twoSellers ? '#c9922c' : '#e5e7eb'), borderRadius: 6, padding: '3px 9px', cursor: 'pointer' }}>2 signers</button>
              </div>
            </div>
            {data.sellers.map((s, i) => (
              <div key={i} style={{ marginBottom: 20 }}>
                <div style={{ fontWeight: 700, fontSize: 12.5, letterSpacing: 0.3, margin: '6px 0 10px' }}>AGREED TO &amp; ACCEPTED BY:</div>
                {i === 0 && spec.partyHeading && <div style={{ fontWeight: 700, marginBottom: 8 }}>{spec.partyHeading}</div>}
                <div data-lk={`seller:${i}:entity`} style={{ maxWidth: 360, marginBottom: 12 }}><RichText value={s.entity} onChange={v => setSeller(i, { entity: v })} placeholder={`${spec.partyNoun} ${i + 1} — entity / name`} /><div style={{ borderBottom: '1px solid #9ca3af', marginTop: -2 }} /></div>
                <div style={{ display: 'flex', alignItems: 'flex-end', marginBottom: 12, maxWidth: 420 }}><span>Signature:</span><span style={SIGLINE} /><span style={{ fontFamily: "'DM Sans',sans-serif", fontSize: 10.5, color: '#b08833', marginLeft: 8, whiteSpace: 'nowrap' }}>✎ signed at e-sign</span></div>
                <div style={{ display: 'flex', alignItems: 'flex-end', marginBottom: 12, maxWidth: 420 }}><span>Name:</span><div data-lk={`seller:${i}:signatory`} style={{ flex: 1, marginLeft: 8, borderBottom: '1px solid #9ca3af' }}><RichText value={s.signatory} onChange={v => setSeller(i, { signatory: v })} placeholder="printed name" /></div></div>
                <div style={{ display: 'flex', alignItems: 'flex-end', maxWidth: 420 }}><span>Date:</span><span style={SIGLINE} /><span style={{ fontFamily: "'DM Sans',sans-serif", fontSize: 10.5, color: '#b08833', marginLeft: 8, whiteSpace: 'nowrap' }}>✎ signed at e-sign</span></div>
              </div>
            ))}

            {spec.exhibit && (
              <div style={{ marginTop: 26, paddingTop: 18, borderTop: '1px dashed #d1d5db', textAlign: 'center' }}>
                <div style={{ fontWeight: 700, fontSize: 15, marginBottom: 10 }}>{spec.exhibit.title}</div>
                <img src={spec.exhibit.imagePath} alt={spec.exhibit.title} style={{ maxWidth: '100%', display: 'block', margin: '0 auto' }} />
                <div style={{ fontFamily: "'DM Sans',sans-serif", fontSize: 10.5, color: '#9ca3af', marginTop: 6 }}>Attached as its own page in the PDF.</div>
              </div>
            )}

            {(data.exhibits ?? []).length > 0 && (
              <div style={{ marginTop: 22, paddingTop: 14, borderTop: '1px dashed #d1d5db', fontFamily: "'DM Sans',sans-serif" }}>
                <div style={{ fontSize: 11, letterSpacing: 1, textTransform: 'uppercase', color: '#6b7280', fontWeight: 700, marginBottom: 8 }}>Attached exhibits</div>
                {(data.exhibits ?? []).map((ex, i) => (
                  <div key={ex.id} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '7px 10px', background: '#f9fafb', border: '1px solid #e5e7eb', borderRadius: 8, marginBottom: 6, fontSize: 13 }}>
                    <span aria-hidden>{ex.kind === 'pdf' ? '📄' : '🖼️'}</span>
                    <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}><b>Exhibit {exhibitLetter(i + (spec.exhibit ? 1 : 0))}</b> — {ex.title}</span>
                    <label title="A cover sheet (“EXHIBIT A” + title) before the file's pages" style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 12, color: '#6b7280', cursor: 'pointer', flexShrink: 0 }}>
                      <input type="checkbox" checked={ex.cover !== false} onChange={e => setData(d => ({ ...d, exhibits: (d.exhibits ?? []).map(x => x.id === ex.id ? { ...x, cover: e.target.checked ? undefined : false } : x) }))} /> Cover sheet
                    </label>
                    <button onClick={() => setData(d => ({ ...d, exhibits: (d.exhibits ?? []).filter(e => e.id !== ex.id) }))} title="Take this exhibit off the letter" aria-label={`Remove exhibit ${ex.title}`}
                      style={{ background: 'none', border: 'none', color: '#9ca3af', cursor: 'pointer', fontSize: 16, minWidth: 28, minHeight: 28 }}>✕</button>
                  </div>
                ))}
                <div style={{ fontSize: 11, color: '#9ca3af' }}>Each becomes a cover sheet plus its pages at the end of the PDF. Tell the Copilot “attach this PDF as an exhibit” to add one.</div>
              </div>
            )}

            {/* Footer */}
            <div style={{ borderTop: '3px solid #1c1c1f', marginTop: 26, paddingTop: 8, textAlign: 'center' }}>
              <div style={{ fontStyle: 'italic', fontSize: 11, color: '#3a3a3f' }}>{FOOT_TAG}</div>
              <div style={{ fontSize: 9.5, color: '#57595e', marginTop: 2 }}>{FOOT_CONTACT}</div>
            </div>
          </div>
        )}
      </div>

      {showHistory && (
        <div onClick={() => setShowHistory(false)} style={{ position: 'absolute', inset: 0, background: 'rgba(15,18,20,0.4)', display: 'flex', justifyContent: 'flex-end', zIndex: 20, fontFamily: "'DM Sans',sans-serif" }}>
          <div onClick={e => e.stopPropagation()} style={{ width: 380, maxWidth: '92%', background: '#fff', height: '100%', overflowY: 'auto', boxShadow: '-8px 0 30px rgba(0,0,0,0.15)' }}>
            <div style={{ display: 'flex', alignItems: 'center', padding: '14px 18px', borderBottom: '1px solid #eef0f2', position: 'sticky', top: 0, background: '#fff' }}>
              <div style={{ flex: 1, fontSize: 15, fontWeight: 800, color: '#1a1a1a' }}>🕘 Edit history</div>
              <button onClick={() => setShowHistory(false)} style={{ background: 'none', border: 'none', fontSize: 16, color: '#9ca3af', cursor: 'pointer' }}>✕</button>
            </div>
            <div style={{ padding: 14 }}>
              {edits.length === 0 ? <div style={{ fontSize: 13, color: '#9ca3af' }}>No changes recorded yet. Every save logs who changed what.</div> : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                  {edits.map(e => (
                    <div key={e.id} style={{ borderLeft: '2px solid #e6d3a2', paddingLeft: 12 }}>
                      <div style={{ fontSize: 13, color: '#1a1a1a', fontWeight: 600 }}>{e.summary}</div>
                      <div style={{ fontSize: 11.5, color: '#9ca3af', marginTop: 2 }}>{e.editor} · {new Date(e.created_at).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}</div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
      {emailDocId && <EmailDocDialog submissionId={emailDocId} token={authToken} onClose={() => setEmailDocId(null)} />}
    </div>
  );
}
