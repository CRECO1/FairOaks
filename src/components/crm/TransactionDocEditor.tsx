'use client';

import React, { useEffect, useRef, useState, useCallback } from 'react';
import { PDFDocument, rgb } from 'pdf-lib';
import { parseRich, drawRichText, drawnWidth, hasMarkup, FORM_FONT_SIZE, FORM_INK_HEX, FORM_INK_RGB, FORM_FONT_CSS } from '@/lib/rich-text';
import { embedFormFonts } from '@/lib/form-fonts';
import RichText, { RtFormatButtons } from '@/components/crm/RichText';
import LoiBuilder from '@/components/crm/LoiBuilder';
import LeaseDraftModal, { type LeaseDraftValues } from '@/components/crm/LeaseDraftModal';
import { LOI_PURCHASE_SPEC, leaseSpec, assetFromFormName } from '@/lib/loi-spec';
import EmailDocDialog from '@/components/crm/EmailDocDialog';
import { setOpenDoc, DOC_UPDATED_EVENT } from '@/lib/open-doc';
import { useLiveForm } from '@/components/crm/forms/useLiveForm';

// The Letters of Intent are dynamic term-list docs, not fixed overlay forms —
// whichever surface opens one (deals page, property, Transaction Docs library),
// hand it to the builder so it never gets filled as flat fields. Matching by id is
// the backstop for callers that don't pass a form_code.
// The 8000 Fair Oaks Building Lease — generated from values by lib/lease-doc.ts.
const LEASE_FORM_ID = 'de642507-388e-4ab4-b19e-b2b385841ddc';
const LOI_PURCHASE_FORM_ID = 'b58b11d1-c5fb-4861-97c5-97b0ab1026fb';
const LOI_LEASE_FORM_IDS = [
  '185d29b9-6fbe-4611-b6c4-9e5e2d54ecf2',   // Letter of Intent to Lease
  '5079ae91-2261-4606-9bd6-d19f6a9e674e',   // Office — Letter of Intent to Lease
  '0962a496-0faf-48e1-a05d-bcfff590e24c',   // Industrial — Letter of Intent to Lease
];

// A zipForms-style fillable editor: renders a flat PDF's pages inline (pdf.js),
// lets an agent drop text/check fields anywhere, type into them, then generates
// a completed PDF with the values stamped on (pdf-lib). Field positions are
// stored as page-relative fractions (0..1) so they're resolution-independent.

interface Field {
  id: string;
  page: number;      // 1-based
  fx: number; fy: number;   // top-left, fraction of page w/h
  fw: number;               // width fraction
  value: string;
  size: number;             // font size in PDF points
  type: 'text' | 'check' | 'signature' | 'initial' | 'date' | 'strike' | 'insert' | 'note';
  signerRole?: string;      // signature/initial/date placeholders belong to a party
  signerKey?: string;       // …and, when the signers are known by name, to that PERSON
  signerEmail?: string;     // that person's email (lowercase) and name, saved WITH the spot: a reopened draft gets fresh keys, and the
  signerName?: string;      // email is how a spot finds its signer again — never the role, which several people can share
  fieldKey?: string;        // fields sharing a key fill together (type once, fill everywhere)
  label?: string;           // human label, shown as the blank's placeholder
  color?: 'red' | 'black';  // strike lines: red (default) or plain black
  defaultValue?: string;    // template's starting text, kept so re-saving the layout preserves it
  optional?: boolean;       // a signer's fill-in the signer may leave empty (e.g. a Title that only an entity has)
}
// Only the PDF's own point dimensions are kept — the rendered pixel size is now
// decided by CSS (width:100% capped at RENDER_W, with a matching aspect-ratio).
interface PageDim { num: number; pw: number; ph: number; }

const RENDER_W = 850;
// Redline marks: an agent's proposed edits drawn ON the document — strike this text,
// insert that text, leave a margin note. They are never signer fields (no signerRole), so
// the e-sign routes (which whitelist signature/initial/date/text/check) ignore them.
const REDLINE_TYPES = ['strike', 'insert', 'note'];
const isRedline = (t: string) => REDLINE_TYPES.includes(t);
const RED = '#d92626';
// Greedy word-wrap for the PDF (pdf-lib has no layout engine).
function wrapPlain(font: { widthOfTextAtSize: (t: string, s: number) => number }, text: string, size: number, maxW: number): string[] {
  const out: string[] = [];
  for (const para of text.split('\n')) {
    let line = '';
    for (const w of para.split(/\s+/).filter(Boolean)) {
      const next = line ? `${line} ${w}` : w;
      if (line && font.widthOfTextAtSize(next, size) > maxW) { out.push(line); line = w; } else line = next;
    }
    out.push(line);
  }
  return out;
}
const THUMB_W = 150;          // page-navigator thumbnails render at their own small scale
let _idc = 0;
// While a form is shared live, two people can add a blank in the same instant — a random suffix keeps their ids apart.
let _liveIds = false;
const nextId = () => (_liveIds ? `f${++_idc}x${Math.random().toString(36).slice(2, 6)}` : `f${++_idc}`);
const bumpIdc = (vals: { id?: string }[]) => { for (const v of vals) { const m = /^f(\d+)/.exec(String(v.id ?? '')); if (m) _idc = Math.max(_idc, Number(m[1])); } };
// Keep a saved document's field ids across reopen → save. The server's edit history
// matches fields by id, so re-numbering them on every load made it log phantom
// "Filled …/Cleared …" changes (or credit an edit to the wrong field). New fields get
// ids above the highest one in use so they can't collide with a kept id.
function adoptIds<T extends { id?: string }>(vals: T[]): (T & { id: string })[] {
  for (const v of vals) { const m = /^f(\d+)$/.exec(String(v.id ?? '')); if (m) _idc = Math.max(_idc, Number(m[1])); }
  const seen = new Set<string>();
  return vals.map(v => {
    const id = v.id && !seen.has(String(v.id)) ? String(v.id) : nextId();
    seen.add(id);
    return { ...v, id };
  });
}

// A fingerprint of what the agent sees in the blanks, to tell "I have unsaved typing" from "the
// Copilot changed it" when a live edit arrives.
const valsOf = (fs: { id: string; value: string }[]) => JSON.stringify(fs.map(f => [f.id, f.value]));

// pdf-lib's StandardFonts.Helvetica can only draw WinAnsi (Latin-1) glyphs;
// any smart quote / dash / check mark / emoji throws mid-render. Map the common
// typographic characters to ASCII and drop anything else so a save never crashes.
const winAnsi = (s: string): string =>
  (s || '')
    .replace(/[‘’‚′]/g, "'")
    .replace(/[“”„″]/g, '"')
    .replace(/[–—−]/g, '-')
    .replace(/…/g, '...')
    .replace(/[•●]/g, '*')
    .replace(/[✓✔✅]/g, 'X')
    .replace(/ /g, ' ')
    // eslint-disable-next-line no-control-regex
    .replace(/[^\x09\x0A\x0D\x20-\xFF]/g, '');

type TemplateRow = { page?: number; x: number; y: number; w: number; type?: string; field_key?: string | null; label?: string | null; default_value?: string | null; signer_role?: string | null };
interface DealLite { id: string; client?: string; property?: string; type?: string; }

// A named person this document will be sent to. When the caller knows the actual
// recipients (the E-Sign composer does), fields are placed against a person rather
// than an abstract role — so two clients on one document can't collide.
export interface EditorRecipient { key: string; name: string; email: string; role: string; color: string }
export type EditorField = { page: number; fx: number; fy: number; fw: number; type: string; signerRole?: string; signerKey?: string; signerEmail?: string; signerName?: string; size?: number; label?: string; optional?: boolean };

export default function TransactionDocEditor({
  form, url, authToken, isAdmin, deals, dealId, listingId, businessUnit, submissionId, fieldPrefill, isMobile = false, keysEnabled = true, recipients, onSend, onFieldsChange, onBack, onToast, onClose, onSaved, autoSave = false,
}: {
  /** templateName / templateCode: the library form behind a SAVED document, when `name` is the document's own title. */
  form: { id: string; name: string; templateName?: string; templateCode?: string };
  url: string;
  authToken?: string;
  isAdmin?: boolean;
  deals?: DealLite[];
  dealId?: string;
  listingId?: string;  // when set, the doc saves into this property's folder (deal picker hidden)
  businessUnit?: string;
  submissionId?: string;
  fieldPrefill?: Record<string, string>;  // field_key → value, seeded into a blank form (e.g. the agent's own info)
  isMobile?: boolean;
  /** Keyboard shortcuts for placed fields (Delete / arrows / Esc). The e-sign composer turns them off while a setup or review screen is on top. */
  keysEnabled?: boolean;
  // The people signing, in order. Given these, the toolbar picks a PERSON instead of
  // a role and every placed field is addressed to them by name.
  recipients?: EditorRecipient[];
  // Turns the editor into the middle step of the send flow: saves, then hands the
  // placements up so the caller can review and send.
  onSend?: (fields: EditorField[]) => void;
  // Reports the placements as they change, so the caller can keep its own view of
  // them current (e.g. to warn that a field's signer has just been removed).
  onFieldsChange?: (fields: EditorField[]) => void;
  onBack?: () => void;
  onToast?: (msg: string) => void;
  onClose: () => void;
  onSaved?: () => void;
  // Forms opened from My Drive save themselves a few seconds after the last change (no need to press Save).
  autoSave?: boolean;
}) {
  const [pages, setPages] = useState<PageDim[]>([]);
  const [fields, setFields] = useState<Field[]>([]);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [tool, setTool] = useState<'text' | 'check' | 'signature' | 'initial' | 'date' | 'strike' | 'insert' | 'note' | 'select'>('select');
  const [sigRole, setSigRole] = useState<string>('client');
  // Which recipient the next field belongs to (composer mode).
  const [sigKey, setSigKey] = useState<string>(recipients?.[0]?.key ?? '');
  useEffect(() => {
    // Keep the picker on a recipient that still exists after an edit upstream.
    if (recipients?.length && !recipients.some(r => r.key === sigKey)) setSigKey(recipients[0].key);
  }, [recipients, sigKey]);
  const recByKey = React.useMemo(() => new Map((recipients ?? []).map(r => [r.key, r])), [recipients]);
  const activeRec = recByKey.get(sigKey) ?? recipients?.[0];
  // A placed spot remembers WHO it is for (email + name), not just a key. Keys are made fresh every time the composer opens, so:
  //  • a spot whose key is still current just keeps its stamp in step with the recipient (a fixed typo in the email follows the spot);
  //  • a spot whose key is gone (a reopened draft) finds its signer again by EMAIL, but only when exactly one recipient has that email.
  // A role is never used for this: two clients can share a role, and silently handing a signature to the wrong person is the worst failure here.
  useEffect(() => {
    if (!recipients?.length) return;
    setFields(fs => {
      let changed = false;
      const next = fs.map(f => {
        if (!['signature', 'initial', 'date', 'text', 'check'].includes(f.type) || !f.signerKey) return f;
        let rec = recByKey.get(f.signerKey);
        if (!rec && f.signerEmail) {
          const same = recipients.filter(r => r.email.trim().toLowerCase() === f.signerEmail);
          if (same.length === 1) rec = same[0];
        }
        if (!rec) return f;
        const email = rec.email.trim().toLowerCase(), name = rec.name.trim();
        if (f.signerKey === rec.key && f.signerEmail === email && f.signerName === name) return f;
        changed = true;
        return { ...f, signerKey: rec.key, signerRole: rec.role, signerEmail: email, signerName: name };
      });
      return changed ? next : fs;
    });
  }, [recipients, recByKey, fields]);
  const [selected, setSelected] = useState<string | null>(null);
  const [hovered, setHovered] = useState<string | null>(null);
  // Page navigator: which page is currently in view, and the scroller to jump in.
  const [activePage, setActivePage] = useState(1);
  const pagesRef = useRef<HTMLDivElement>(null);
  const [busy, setBusy] = useState(false);
  // Edit history for this document (who changed what, from /form-submissions/[id]).
  const [edits, setEdits] = useState<{ id: string; summary: string; editor: string; created_at: string }[]>([]);
  const [showHistory, setShowHistory] = useState(false);
  const [dealSel, setDealSel] = useState<string>(dealId ?? '');
  // A lease generated from values (the 8000 Fair Oaks lease) is edited as values and
  // regenerated — never as overlay fields on the blank master (see load below).
  const [leaseValues, setLeaseValues] = useState<LeaseDraftValues | null>(null);
  const subIdRef = useRef<string | undefined>(submissionId);
  // The saved copy this form is shared under (set once it has been saved; a brand-new form is solo until then).
  const [liveSubId, setLiveSubId] = useState<string | undefined>(submissionId);
  const [emailDocId, setEmailDocId] = useState<string | null>(null);
  // Pages used to render at a hard 850px, which overflows any phone. They now fill
  // the available width, capped at RENDER_W — so desktop still lands on exactly 850
  // and narrower screens scale down. 'full' pins the page back to 850 with
  // horizontal scroll, for tapping small fields precisely on a phone.
  const [zoom, setZoom] = useState<'fit' | 'full'>('fit');
  const [noticeOpen, setNoticeOpen] = useState(isMobile);
  // Phone: the placing tools (hint, signer, tool strip) take half the screen. They open by default only where placing is the job (the e-sign
  // composer); filling in a form starts with the form.
  const [toolsOpen, setToolsOpen] = useState(!!(recipients && recipients.length) || !!onSend);

  const bytesRef = useRef<Uint8Array | null>(null);
  const pdfRef = useRef<{ getPage: (n: number) => Promise<PdfPage> } | null>(null);
  const drag = useRef<{ id: string; sx: number; sy: number; ofx: number; ofy: number; pw: number; ph: number } | null>(null);
  // Resize state for text / checkbox fields: horizontal drag grows the box width (fw),
  // vertical drag grows the text (font size), so a box can be scaled to fit the space.
  const resize = useRef<{ id: string; sx: number; sy: number; ofw: number; osize: number; pw: number; ph: number } | null>(null);

  // The LOIs are delegated to the builder (see the early return below) — skip all
  // overlay PDF/field loading for them.
  // By id for the known templates, and by name so a lease LOI added to the library
  // later (e.g. the Short-Term to Long-Term letter) still opens in the builder when it
  // is launched from Transaction Docs, which doesn't pass a form_code.
  // A saved letter is titled for its deal ("LOI - Tenant (Property)"), so judge by the template it came from.
  const templateName = form.templateName || form.name || '';
  const isLoiLease = LOI_LEASE_FORM_IDS.includes(form.id) || form.templateCode === 'LOI-LEASE' || /letter of intent to lease/i.test(templateName);
  const isLoi = form.id === LOI_PURCHASE_FORM_ID || form.templateCode === 'LOI-PURCHASE' || isLoiLease;
  const imported = !form.id;

  // ── Load PDF + measure pages ────────────────────────────────────────────────
  useEffect(() => {
    if (isLoi) return;
    let cancelled = false;
    (async () => {
      try {
        setStatus('loading');
        const pdfjs = await import('pdfjs-dist');
        pdfjs.GlobalWorkerOptions.workerSrc = '/pdf.worker.min.mjs';
        const resp = await fetch(url);
        if (!resp.ok) throw new Error(`fetch ${resp.status}`);
        const ab = await resp.arrayBuffer();
        bytesRef.current = new Uint8Array(ab.slice(0)); // copy — pdf.js detaches the buffer
        if (cancelled) return;
        // '' unlocks owner-encrypted TAR/gov PDFs; the standard fonts draw non-embedded Helvetica/Times.
        const pdf = await pdfjs.getDocument({ data: ab, password: '', standardFontDataUrl: new URL('/pdfjs/standard_fonts/', window.location.origin).href }).promise;
        pdfRef.current = pdf as unknown as { getPage: (n: number) => Promise<PdfPage> };
        const dims: PageDim[] = [];
        for (let i = 1; i <= pdf.numPages; i++) {
          const p = await pdf.getPage(i);
          const base = p.getViewport({ scale: 1 });
          dims.push({ num: i, pw: base.width, ph: base.height });
        }
        if (cancelled) return;
        setPages(dims);
        setStatus('ready');
      } catch (e) {
        if (!cancelled) { console.error('[DocEditor]', e); setStatus('error'); }
      }
    })();
    return () => { cancelled = true; };
  }, [url, isLoi]);

  // ── Load fields: a saved submission's values (re-edit) or the blank template ─
  // The auth token is read through a ref, not listed as a dependency: the session
  // refreshes about hourly, and re-running this load then replaced every field the
  // agent had typed (a new doc even fell back to the blank template before re-save).
  // One template row (crm_form_fields) as an editor field.
  const rowToField = (r: TemplateRow): Field => {
    const t = String(r.type || 'text');
    const type: Field['type'] = t === 'check' ? 'check' : t === 'signature' ? 'signature' : t === 'initial' ? 'initial' : (t === 'date' || t === 'date_signed') ? 'date' : 'text';
    return {
      id: nextId(), page: r.page ?? 1, fx: r.x, fy: r.y, fw: r.w,
      // A template may ship starting text (default_value) — e.g. the standard
      // LOI terms, which the agent then edits. The logged-in agent's own info
      // still wins, so agent_name/phone/email fill with the real sender.
      value: (r.field_key && fieldPrefill?.[r.field_key]) || r.default_value || '',
      size: 11, type,
      signerRole: (r.signer_role as Field['signerRole']) ?? undefined,
      fieldKey: r.field_key ?? undefined, label: r.label ?? undefined,
      defaultValue: r.default_value ?? undefined,
    };
  };
  const authTokenRef = useRef(authToken);
  authTokenRef.current = authToken;
  // Live edits from the Copilot (see lib/open-doc): register what's on screen, reload when it changes.
  const syncedVals = useRef<string>('');
  const fieldsRef = useRef<Field[]>([]);
  fieldsRef.current = fields;
  // Live co-filling: everyone with this saved form open shares the blanks, with who-is-where presence (see forms/useLiveForm).
  const live = useLiveForm<Field>({
    submissionId: liveSubId, enabled: !isLoi && !onSend && !!liveSubId && form.id !== LEASE_FORM_ID && status === 'ready',
    fields, selected,
    setFields: fs => { bumpIdc(fs); setFields(fs); },
  });
  _liveIds = live.status !== 'off';
  const liveRef = useRef(live); liveRef.current = live;
  const lockOf = live.lockOf;
  const formNameRef = useRef(form.name);
  formNameRef.current = form.name;
  useEffect(() => {
    if (isLoi || !submissionId) return;
    setOpenDoc({ submissionId, title: formNameRef.current, kind: 'form' });
    return () => setOpenDoc(null);
  }, [submissionId, isLoi]);
  useEffect(() => {
    if (isLoi) return;
    const onUpdated = async (e: Event) => {
      const id = (e as CustomEvent).detail?.submissionId as string | undefined;
      if (!id || id !== (subIdRef.current ?? submissionId)) return;
      if (form.id === LEASE_FORM_ID) return;   // leases are generated from a values form, not edited in place
      if (valsOf(fieldsRef.current) !== syncedVals.current) {
        onToast?.('✨ Copilot edited this document, but you have unsaved changes here — save or close, then reopen it to see them.');
        return;
      }
      try {
        const h: Record<string, string> = {};
        if (authTokenRef.current) h.Authorization = `Bearer ${authTokenRef.current}`;
        const r = await fetch(`/api/crm/form-submissions/${id}`, { headers: h });
        const j = await r.json();
        const vals = j?.submission?.values;
        if (Array.isArray(vals) && vals.length) {
          const adopted = adoptIds(vals as Field[]);
          setFields(adopted);
          syncedVals.current = valsOf(adopted);
          if (Array.isArray(j.edits)) setEdits(j.edits);
          onToast?.('✨ Copilot updated this document');
        }
      } catch { /* the next open will show it */ }
    };
    window.addEventListener(DOC_UPDATED_EVENT, onUpdated);
    return () => window.removeEventListener(DOC_UPDATED_EVENT, onUpdated);
  }, [isLoi, submissionId, form.id, onToast]);
  useEffect(() => {
    if (isLoi) return;
    let cancelled = false;
    (async () => {
      try {
        const h: Record<string, string> = {};
        if (authTokenRef.current) h.Authorization = `Bearer ${authTokenRef.current}`;
        if (submissionId) {
          const r = await fetch(`/api/crm/form-submissions/${submissionId}`, { headers: h });
          const j = await r.json();
          if (cancelled) return;
          setEdits(Array.isArray(j.edits) ? j.edits : []);
          const bd = j.submission?.builder_data;
          if (form.id === LEASE_FORM_ID && bd && typeof bd === 'object' && !onSend) {
            const keys: (keyof LeaseDraftValues)[] = ['tenant_name', 'building', 'suite', 'effective_date', 'term_months', 'end_date', 'monthly_rent', 'security_deposit', 'tenant_phone', 'tenant_email', 'tenant_signer', 'monthly_rent_year2', 'year2_start', 'internet_fee'];
            setLeaseValues(Object.fromEntries(keys.map(k => [k, String((bd as Record<string, unknown>)[k] ?? '')])) as unknown as LeaseDraftValues);
            return;
          }
          const vals = j.submission?.values;
          if (Array.isArray(vals) && vals.length) {
            const adopted = adoptIds(vals as Field[]);
            syncedVals.current = valsOf(adopted);
            // If teammates are already filling this form live, THEIR state is newer than the saved copy — never replace it.
            if (liveRef.current.hasLiveState()) return;
            setFields(adopted);
            return;
          }
        }
        if (imported) return;                 // nothing to inherit — the agent places every field
        const res = await fetch(`/api/crm/forms/${form.id}/fields`, { headers: h });
        const json = await res.json();
        if (cancelled || !Array.isArray(json.fields)) return;
        setFields(json.fields.map((r: TemplateRow) => rowToField(r)));
      } catch { /* no template yet */ }
    })();
    return () => { cancelled = true; };
  }, [form.id, submissionId, imported]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── Add a field on click ────────────────────────────────────────────────────
  const onPageClick = useCallback((e: React.MouseEvent, pd: PageDim) => {
    if (tool === 'select') return;
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    let fx = (e.clientX - rect.left) / rect.width;
    let fy = (e.clientY - rect.top) / rect.height;
    const id = nextId();
    const isSig = tool === 'signature' || tool === 'initial' || tool === 'date';
    let fw = tool === 'check' ? 0.03 : tool === 'initial' ? 0.07 : tool === 'date' ? 0.12 : tool === 'signature' ? 0.22 : tool === 'note' ? 0.24 : tool === 'strike' ? 0.3 : 0.28;
    // Snap into the printed blank nearest the click (same kind of spot, same page, not already taken by this signer), so initials land IN the
    // footer blank and a signature sits ON its line. Click well away from any blank and it goes exactly where clicked.
    if (isSig || tool === 'text') {
      const mine = fieldsRef.current.filter(o => o.type === tool && o.page === pd.num && (o.signerKey ?? '') === (activeRec?.key ?? ''));
      const near = (guidesRef.current ?? [])
        .filter(g => g.type === tool && g.page === pd.num && !mine.some(o => Math.abs(o.fx - g.fx) < 0.02 && Math.abs(o.fy - g.fy) < 0.012))
        .map(g => ({ g, d: Math.hypot((g.fx - fx) * pd.pw, (g.fy - fy) * pd.ph) }))
        .filter(x => x.d < 60).sort((a, b) => a.d - b.d)[0];
      if (near) { fx = near.g.fx; fy = near.g.fy; fw = near.g.fw; }
    }
    if (isRedline(tool)) {
      // A redline mark belongs to nobody — it is the agent's own proposed edit.
      setFields(f => [...f, { id, page: pd.num, fx, fy, fw, value: '', size: tool === 'note' ? 9 : 11, type: tool as Field['type'],
        label: tool === 'insert' ? 'Inserted text' : tool === 'note' ? 'Comment' : undefined }]);
      setSelected(id);
      setTool('select');
      // Typing marks (insert / margin note): put the cursor straight in the new box so the agent can just type.
      if (tool === 'insert' || tool === 'note') setTimeout(() => (document.getElementById(`rl-${id}`) as HTMLElement | null)?.focus(), 60);
      return;
    }
    // Assign to the active recipient when composing an envelope (recipients present):
    // that's how a text / checkbox input reaches a specific signer, exactly like a
    // signature does. In the type-once library editor (no recipients) it stays a blank
    // the agent fills before generating the PDF.
    // In the library editor a placed checkbox is the agent's own mark, so it starts
    // ticked. When composing for signers it is a box for THEM to tick — pre-ticking it
    // would bake an X into the PDF before sending that the signer could never remove.
    // A new text field gets a hint: an empty, unlabeled field used to render as a
    // sliver agents couldn't click into.
    setFields(f => [...f, { id, page: pd.num, fx, fy, fw, value: tool === 'check' && !activeRec ? '✔' : '', size: 11, type: tool,
      label: tool === 'text' ? 'Text' : undefined,
      signerRole: activeRec?.role ?? (isSig ? sigRole : undefined),
      signerKey: activeRec ? activeRec.key : undefined,
      signerEmail: activeRec ? activeRec.email.trim().toLowerCase() : undefined, signerName: activeRec ? activeRec.name.trim() : undefined }]);
    setSelected(id);
    setTool('select');
  }, [tool, sigRole, activeRec]);

  // ── Drag ────────────────────────────────────────────────────────────────────
  // The page's pixel size is read live off the DOM at drag time — it varies with the
  // viewport now that pages are width-driven, and measuring on demand can't go stale.
  const beginDrag = (id: string, clientX: number, clientY: number, f: Field, fieldBox: HTMLElement) => {
    const page = fieldBox.closest('[data-pdf-page]');
    if (!page) return;
    const r = page.getBoundingClientRect();
    setSelected(id);
    drag.current = { id, sx: clientX, sy: clientY, ofx: f.fx, ofy: f.fy, pw: r.width, ph: r.height };
  };
  const onDragStart = (e: React.MouseEvent<HTMLDivElement>, f: Field) => {
    e.stopPropagation();
    beginDrag(f.id, e.clientX, e.clientY, f, e.currentTarget);
  };
  // Only an already-selected field takes over touch, so a finger landing on any of
  // the dozens of blank-line fields still scrolls the page rather than dragging.
  // The grip is exempt: touching it is already an unambiguous "move this".
  const onTouchDragStart = (e: React.TouchEvent<HTMLDivElement>, f: Field, viaGrip = false) => {
    if (!viaGrip && selected !== f.id) return;
    const t = e.touches[0]; if (!t) return;
    e.stopPropagation();
    beginDrag(f.id, t.clientX, t.clientY, f, e.currentTarget);
  };
  const beginResize = (id: string, clientX: number, clientY: number, f: Field, handle: HTMLElement) => {
    const page = handle.closest('[data-pdf-page]');
    if (!page) return;
    const r = page.getBoundingClientRect();
    setSelected(id);
    resize.current = { id, sx: clientX, sy: clientY, ofw: f.fw, osize: f.size, pw: r.width, ph: r.height };
  };
  const onResizeStart = (e: React.MouseEvent<HTMLDivElement>, f: Field) => { e.stopPropagation(); beginResize(f.id, e.clientX, e.clientY, f, e.currentTarget); };
  const onTouchResizeStart = (e: React.TouchEvent<HTMLDivElement>, f: Field) => { const t = e.touches[0]; if (!t) return; e.stopPropagation(); beginResize(f.id, t.clientX, t.clientY, f, e.currentTarget); };
  useEffect(() => {
    const apply = (clientX: number, clientY: number) => {
      const rz = resize.current;
      if (rz) {
        // Dragging only changes the box's WIDTH. The text size is locked to the form's one size.
        const dfw = (clientX - rz.sx) / rz.pw;
        setFields(fs => fs.map(f => f.id === rz.id ? { ...f, fw: Math.max(0.03, Math.min(0.97, rz.ofw + dfw)), size: isRedline(f.type) ? f.size : FORM_FONT_SIZE } : f));
        return;
      }
      const d = drag.current; if (!d) return;
      const dfx = (clientX - d.sx) / d.pw;
      const dfy = (clientY - d.sy) / d.ph;
      setFields(fs => fs.map(f => f.id === d.id ? { ...f, fx: Math.max(0, Math.min(0.98, d.ofx + dfx)), fy: Math.max(0, Math.min(0.99, d.ofy + dfy)) } : f));
    };
    const move = (e: MouseEvent) => { apply(e.clientX, e.clientY); };
    const touchMove = (e: TouchEvent) => {
      const t = e.touches[0]; if (!t || (!drag.current && !resize.current)) return;
      // Non-passive so the page doesn't scroll out from under the field being moved.
      e.preventDefault();
      apply(t.clientX, t.clientY);
    };
    const up = () => { drag.current = null; resize.current = null; };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
    window.addEventListener('touchmove', touchMove, { passive: false });
    window.addEventListener('touchend', up);
    window.addEventListener('touchcancel', up);
    return () => {
      window.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', up);
      window.removeEventListener('touchmove', touchMove);
      window.removeEventListener('touchend', up);
      window.removeEventListener('touchcancel', up);
    };
  }, []);

  // Typing in a field also fills every other field that shares its fieldKey — so a
  // tenant name / suite / date entered once propagates to all its occurrences.
  const updateVal = (id: string, value: string) => setFields(fs => {
    const key = fs.find(f => f.id === id)?.fieldKey;
    return fs.map(f => (f.id === id || (key && f.fieldKey === key)) ? { ...f, value } : f);
  });
  // Deleted fields go on an undo stack (⌘Z or the Undo button in the rail).
  const [deletedStack, setDeletedStack] = useState<Field[]>([]);
  const delField = (id: string) => {
    setFields(fs => { const gone = fs.find(f => f.id === id); if (gone) setDeletedStack(st => [...st.slice(-49), gone]); return fs.filter(f => f.id !== id); });
    setSelected(null);
  };
  const undoDelete = useCallback(() => {
    setDeletedStack(st => {
      const last = st[st.length - 1]; if (!last) return st;
      setFields(fs => fs.some(f => f.id === last.id) ? fs : [...fs, last]);
      setSelected(last.id);
      return st.slice(0, -1);
    });
  }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return; // leave text undo alone
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === 'z' && deletedStack.length) { e.preventDefault(); undoDelete(); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [deletedStack.length, undoDelete]);
  // Placing spots precisely, from the keyboard: Delete removes the selected field, the arrow keys nudge it (Shift = 10x), Esc puts the tool
  // down and deselects. Never while typing, never from a focused button, never while a dialog / setup / review screen is on top, never on a
  // field a teammate has locked — and a typed answer or a ticked box is never removed by a key press (use its ✕).
  useEffect(() => {
    if (!keysEnabled) return;
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT|BUTTON)$/.test(t.tagName))) return;
      if (t && t.closest && t.closest('[role="dialog"], [role="menu"]')) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === 'Escape') { if (tool !== 'select' || selected) { setTool('select'); setSelected(null); } return; }
      if (!selected || lockOf(selected)) return;
      if (e.key === 'Delete' || e.key === 'Backspace') {
        const f = latestFields.current.find(x => x.id === selected);
        if (f && (f.type === 'text' || f.type === 'check') && String(f.value ?? '').trim()) return;   // it holds an answer
        e.preventDefault(); delField(selected); return;
      }
      const step = e.shiftKey ? 0.013 : 0.0013;   // about 10 px / 1 px on a normal-width page
      const dx = e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0;
      const dy = e.key === 'ArrowUp' ? -step : e.key === 'ArrowDown' ? step : 0;
      if (!dx && !dy) return;
      e.preventDefault();
      setFields(fs => fs.map(f => f.id === selected ? { ...f, fx: Math.min(Math.max(0, f.fx + dx), Math.max(0, 1 - f.fw)), fy: Math.min(Math.max(0, f.fy + dy), 1) } : f));
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected, tool, lockOf, keysEnabled]);

  // Put back any field from the form's standard layout that is missing from this
  // document (e.g. deleted by accident and saved). Fields still present — matched by
  // page + position — are left untouched, and a restored field that shares a
  // fill-once key picks up the value already typed for that key.
  const restoreTemplateFields = useCallback(async () => {
    try {
      const h: Record<string, string> = {};
      if (authTokenRef.current) h.Authorization = `Bearer ${authTokenRef.current}`;
      const res = await fetch(`/api/crm/forms/${form.id}/fields`, { headers: h });
      const json = await res.json();
      if (!Array.isArray(json.fields)) { onToast?.('Could not load the form layout'); return; }
      const near = (r: TemplateRow) => fields.some(f => f.page === (r.page ?? 1) && Math.abs(f.fx - r.x) < 0.006 && Math.abs(f.fy - r.y) < 0.006);
      const missing = (json.fields as TemplateRow[]).filter(r => !near(r));
      if (!missing.length) { onToast?.('No fields are missing'); return; }
      setFields(fs => [...fs, ...missing.map(r => {
        const f = rowToField(r);
        const shared = f.fieldKey ? fs.find(x => x.fieldKey === f.fieldKey && x.value)?.value : undefined;
        return shared ? { ...f, value: shared } : f;
      })]);
      setDeletedStack([]);   // those deletions are back now — undo would duplicate them
      onToast?.(`Restored ${missing.length} field${missing.length === 1 ? '' : 's'}`);
    } catch { onToast?.('Could not load the form layout'); }
  }, [form.id, fields, onToast]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── Generate filled PDF ─────────────────────────────────────────────────────
  const build = useCallback(async (withMarks = true): Promise<Uint8Array | null> => {
    if (!bytesRef.current) return null;
    // Texas REALTORS PDFs ship with permission encryption; pdf-lib refuses to
    // load them for editing unless we explicitly ignore it.
    const doc = await PDFDocument.load(bytesRef.current, { ignoreEncryption: true });
    const { font, rich } = await embedFormFonts(doc);
    const ink = rgb(...FORM_INK_RGB);
    const pgs = doc.getPages();
    for (const f of fields) {
      const pg = pgs[f.page - 1]; if (!pg) continue;
      if (f.type === 'signature' || f.type === 'initial' || f.type === 'date') continue; // signer placeholders — stamped at signing time
      const { width, height } = pg.getSize();
      if (isRedline(f.type)) {
        if (!withMarks) continue;
        const red = rgb(0.85, 0.15, 0.15);
        const sz = f.size * 0.85;
        const x0 = f.fx * width, w0 = f.fw * width, yb = height - f.fy * height;
        if (f.type === 'strike') {
          const h = sz * 1.1;
          pg.drawLine({ start: { x: x0, y: yb + h * 0.45 }, end: { x: x0 + w0, y: yb + h * 0.45 }, thickness: 1.2, color: f.color === 'black' ? rgb(0.05, 0.05, 0.05) : red });
        } else if (f.type === 'insert') {
          const val = winAnsi(f.value || '').trim();
          if (!val) continue;
          wrapPlain(font, val, sz, Math.max(24, w0 - 4)).forEach((ln, i) => {
            const ly = yb + 2 - i * sz * 1.15;
            pg.drawText(ln, { x: x0 + 2, y: ly, size: sz, font, color: red });
            pg.drawLine({ start: { x: x0 + 2, y: ly - 1.5 }, end: { x: x0 + 2 + font.widthOfTextAtSize(ln, sz), y: ly - 1.5 }, thickness: 0.8, color: red });
          });
        } else {
          const val = winAnsi(f.value || '').trim();
          if (!val) continue;
          const pad = 3, lines = wrapPlain(font, val, sz, Math.max(24, w0 - pad * 2));
          const h = lines.length * sz * 1.2 + pad * 2;
          pg.drawRectangle({ x: x0, y: yb - h, width: w0, height: h, color: rgb(1, 0.96, 0.62), borderColor: rgb(0.8, 0.62, 0.1), borderWidth: 0.8 });
          lines.forEach((ln, i) => pg.drawText(ln, { x: x0 + pad, y: yb - pad - sz * (i + 1) * 1.2 + sz * 0.25, size: sz, font, color: rgb(0.2, 0.15, 0.02) }));
        }
        continue;
      }
      const x = f.fx * width + 2;
      // Baseline sits just above the blank line (detected fy = the underline),
      // matching where the on-screen field renders.
      const y = height - f.fy * height + 2;
      const size = FORM_FONT_SIZE * 0.85;
      if (f.type === 'check') {
        // Centre the X in the printed box (the field is the box: fw wide, bottom at fy)
        // rather than hanging it off the left edge like a line of text.
        if (String(f.value ?? '').trim()) {
          const box = f.fw * width;
          const xw = font.widthOfTextAtSize('X', size);
          const cap = size * 0.72;
          pg.drawText('X', { x: f.fx * width + Math.max(0, (box - xw) / 2), y: height - f.fy * height + Math.max(1, (box - cap) / 2), size, font, color: ink });
        }
        continue;
      }
      const val = winAnsi(f.value || '');
      if (!val) continue;
      // Wrap long values to the field's width instead of running off the page; a short
      // plain value keeps the single-drawText fast path (clean text extraction).
      const maxW = Math.max(24, f.fw * width - 4);
      if (hasMarkup(val)) {
        drawRichText({ page: pg, runs: parseRich(val), x, y, size, lineHeight: size * 1.08, maxW, fonts: rich, color: ink });
      } else if (drawnWidth(font, val, size) <= maxW) {
        pg.drawText(val, { x, y, size, font, color: ink });
      } else {
        // Too long for the blank: wrap at the same size (never shrink), so every field matches.
        drawRichText({ page: pg, runs: parseRich(val), x, y, size, lineHeight: size * 1.08, maxW, fonts: rich, color: ink });
      }
    }
    return doc.save();
  }, [fields]);

  const download = useCallback(async () => {
    setBusy(true);
    try {
      const out = await build();
      if (!out) return;
      const blob = new Blob([out.slice()], { type: 'application/pdf' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `${form.name} (filled).pdf`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    } finally { setBusy(false); }
  }, [build, form.name]);

  const saveTemplate = useCallback(async () => {
    if (!window.confirm(`Save this field layout as the standard for “${form.name}”?\n\nEvery new copy of this form will start with these fields in these places. Your answers are not part of it.`)) return;
    setBusy(true);
    try {
      const h: Record<string, string> = { 'Content-Type': 'application/json' };
      if (authToken) h.Authorization = `Bearer ${authToken}`;
      const payload = { fields: fields.map(f => ({ page: f.page, fx: f.fx, fy: f.fy, fw: f.fw, type: f.type, signer_role: f.signerRole ?? null, field_key: f.fieldKey ?? null, label: f.label ?? null, default_value: f.defaultValue ?? null })) };
      const res = await fetch(`/api/crm/forms/${form.id}/fields`, { method: 'PUT', headers: h, body: JSON.stringify(payload) });
      onToast?.(res.ok ? '✓ Field layout saved for this form' : 'Could not save the layout');
    } catch { onToast?.('Could not save the layout'); }
    finally { setBusy(false); }
  }, [fields, authToken, form.id, form.name, onToast]);

  // One save at a time. `silent` = an automatic save: no toast, no busy state, no history refresh.
  const savingRef = useRef(false);
  const [cantSave, setCantSave] = useState(false);   // the server said this person may read the document but not change it: stop trying (autosave would fail every few seconds)
  const doSave = useCallback(async (silent: boolean): Promise<boolean> => {
    if (savingRef.current) return false;
    savingRef.current = true;
    if (!silent) setBusy(true);
    let saved = false;
    const snapAtStart = JSON.stringify(latestFields.current);   // what this save contains
    try {
      // For signature, the saved PDF is the CLEAN document; redline marks stay in the saved
      // field data (so they reopen) and in ⬇ downloads, but never reach a signer's copy.
      const out = await build(!onSend);
      if (!out) return false;
      // base64-encode the PDF in chunks (avoids call-stack limits on big files)
      let bin = '';
      const bytes = new Uint8Array(out);
      const CH = 0x8000;
      for (let i = 0; i < bytes.length; i += CH) bin += String.fromCharCode(...bytes.subarray(i, i + CH));
      const pdfBase64 = btoa(bin);
      const h: Record<string, string> = { 'Content-Type': 'application/json' };
      if (authToken) h.Authorization = `Bearer ${authToken}`;
      const res = await fetch('/api/crm/form-submissions', {
        method: 'POST', headers: h,
        // relink_deal only when the agent actually changed the deal picker: a doc opened
        // from a deal may be a property-level doc mirrored into it, and saving must not
        // re-file it onto that deal.
        body: JSON.stringify({ form_id: form.id || null, deal_id: dealSel || null, relink_deal: dealSel !== (dealId ?? ''), listing_id: listingId ?? null, business_unit: businessUnit, title: form.name, values: fields, pdfBase64, submission_id: subIdRef.current }),
      });
      if (res.ok) {
        saved = true;
        autoRef.current = snapAtStart;   // after ANY successful save (manual, auto, on close) the saved copy is this
        const j = await res.json();
        if (j.submission?.id) { subIdRef.current = j.submission.id; setLiveSubId(j.submission.id); }
        syncedVals.current = valsOf(fields);
        if (subIdRef.current) setOpenDoc({ submissionId: subIdRef.current, title: form.name, kind: 'form' });
        if (!silent) onToast?.(dealSel ? '✓ Saved to the deal' : '✓ Saved to Transaction Docs');
        onSaved?.();
        // Pull the freshly-written audit entry so History reflects this save.
        if (!silent && subIdRef.current) {
          try {
            const hr = await fetch(`/api/crm/form-submissions/${subIdRef.current}`, { headers: authToken ? { Authorization: `Bearer ${authToken}` } : {} });
            const hj = await hr.json();
            setEdits(Array.isArray(hj.edits) ? hj.edits : []);
          } catch { /* history is non-critical */ }
        }
      } else {
        let detail = '';
        try { detail = (await res.json())?.error || ''; } catch { /* non-JSON */ }
        console.error('[saveToDeal] server', res.status, detail);
        if (res.status === 403) setCantSave(true);
        onToast?.(detail ? `Could not save — ${detail}` : `Could not save (${res.status})`);
      }
    } catch (e) {
      console.error('[saveToDeal]', e);
      onToast?.('Could not save');
    }
    finally { if (!silent) setBusy(false); savingRef.current = false; }
    return saved;
  }, [build, onSend, fields, dealSel, dealId, listingId, authToken, form.id, form.name, businessUnit, onToast, onSaved]);
  const saveToDeal = useCallback(() => doSave(false), [doSave]);

  // Auto-save (My Drive): a few seconds after the last change, save quietly in the background. The first loaded state is the
  // saved copy, so merely opening a form never saves; closing the form flushes any change that is still waiting.
  const autoOn = autoSave && !imported && !onSend;
  const autoRef = useRef('');
  const latestFields = useRef<Field[]>([]);
  latestFields.current = fields;
  const [autoState, setAutoState] = useState<'' | 'saving' | 'saved' | 'error'>('');
  useEffect(() => {
    if (!autoOn || status !== 'ready' || cantSave) return;
    const snap = JSON.stringify(fields);
    if (!autoRef.current) { if (!fields.length) return; autoRef.current = snap; return; }   // the PDF can be ready before the fields have loaded: not a baseline yet
    if (snap === autoRef.current) return;
    const t = setTimeout(async () => {
      setAutoState('saving');
      for (let i = 0; i < 10 && savingRef.current; i++) await new Promise(r => setTimeout(r, 500));   // a save is already running: wait for it
      const ok = await doSave(true);
      if (ok) { autoRef.current = snap; setAutoState('saved'); } else setAutoState('error');
    }, 6000);
    return () => clearTimeout(t);
  }, [fields, autoOn, status, doSave, cantSave]);
  // Closing the tab (or reloading) with a change that hasn't been saved yet: the browser asks first.
  useEffect(() => {
    if (!autoOn) return;
    const h = (e: BeforeUnloadEvent) => {
      if (status === 'ready' && autoRef.current && JSON.stringify(latestFields.current) !== autoRef.current) { e.preventDefault(); e.returnValue = ''; }
    };
    window.addEventListener('beforeunload', h);
    return () => window.removeEventListener('beforeunload', h);
  }, [autoOn, status]);
  const closeFailed = useRef(false);
  const requestClose = useCallback(async () => {
    if (autoOn && status === 'ready' && autoRef.current && !closeFailed.current && !cantSave) {
      for (let i = 0; i < 12 && savingRef.current; i++) await new Promise(r => setTimeout(r, 400));   // an autosave is in flight: let it land first
      if (JSON.stringify(latestFields.current) !== autoRef.current) {
        const ok = await doSave(true);
        if (!ok) { closeFailed.current = true; onToast?.('Your latest changes could not be saved, so the form stayed open. Press Save to try again — or press ✕ again to close without them.'); return; }
      }
    }
    onClose();
  }, [autoOn, status, doSave, onClose, onToast, cantSave]);

  // Held in a ref so a caller that re-creates the callback each render can't
  // re-fire this effect and loop.
  const reportRef = useRef(onFieldsChange);
  reportRef.current = onFieldsChange;
  useEffect(() => {
    reportRef.current?.(fields.map(f => ({ page: f.page, fx: f.fx, fy: f.fy, fw: f.fw, type: f.type, signerRole: f.signerRole, signerKey: f.signerKey, signerEmail: f.signerEmail, signerName: f.signerName, size: FORM_FONT_SIZE, label: f.label, optional: f.optional })));
  }, [fields]);

  const sendNow = useCallback(async () => {
    const sig = fields.filter(f => ['signature', 'initial', 'date'].includes(f.type));
    const marks = fields.filter(f => isRedline(f.type)).length;
    if (marks && !window.confirm(`This document has ${marks} redline mark${marks === 1 ? '' : 's'}. Signers receive the clean document without them — use ⬇ Download to share the marked-up copy. Continue?`)) return;
    if (!sig.length && !window.confirm('No signature fields are placed. Signers will sign on an added Signatures page instead. Continue?')) return;
    await saveToDeal();
    // The label travels with the field so the signer is told what the blank is for.
    onSend?.(fields.map(f => ({ page: f.page, fx: f.fx, fy: f.fy, fw: f.fw, type: f.type, signerRole: f.signerRole, signerKey: f.signerKey, signerEmail: f.signerEmail, signerName: f.signerName, size: FORM_FONT_SIZE, label: f.label, optional: f.optional })));
  }, [fields, saveToDeal, onSend]);

  // Jump the document pane to a page, and keep the navigator's highlight in step
  // with wherever the reader actually is.
  const goToPage = useCallback((n: number) => {
    const el = pagesRef.current?.querySelector(`[data-pdf-page="${n}"]`);
    // 'auto', not 'smooth': a smooth scrollIntoView inside this nested scroller was
    // silently cancelled in Chrome, so the page thumbnails highlighted but never jumped.
    el?.scrollIntoView({ behavior: 'auto', block: 'start' });
    setActivePage(n);
  }, []);
  const onPagesScroll = useCallback(() => {
    const box = pagesRef.current; if (!box) return;
    const top = box.getBoundingClientRect().top;
    let best = 1, bestDist = Infinity;
    box.querySelectorAll('[data-pdf-page]').forEach(el => {
      const d = Math.abs((el as HTMLElement).getBoundingClientRect().top - top);
      if (d < bestDist) { bestDist = d; best = Number((el as HTMLElement).dataset.pdfPage); }
    });
    setActivePage(p => (p === best ? p : best));
  }, []);

  // ── Auto-place + stepping through the spots ──────────────────────────────────────────────────────────────────
  // "Auto-place" reads the printed blanks off the document (the footer's "Initialed for Identification by Buyer ___ and Seller ___",
  // each signature block's By / Printed Name / Title lines, a Date blank) and drops one field per blank, addressed to the signers
  // listed — so initials land IN the footer blank instead of wherever a click happened to fall. Run it again and spots already
  // there are left alone.
  // The printed blanks on this document (any party), fetched once, so a spot dropped by hand can snap into the nearest one.
  const guidesRef = useRef<{ page: number; fx: number; fy: number; fw: number; type: string }[] | null>(null);
  useEffect(() => {
    if (!submissionId || !recipients?.length || status !== 'ready' || guidesRef.current) return;
    let dead = false;
    const h: Record<string, string> = { 'Content-Type': 'application/json' };
    if (authTokenRef.current) h.Authorization = `Bearer ${authTokenRef.current}`;
    fetch('/api/crm/esign-autoplace', { method: 'POST', headers: h, body: JSON.stringify({ submission_id: submissionId, guides: true }) })
      .then(r => r.ok ? r.json() : null).then(j => { if (!dead) guidesRef.current = Array.isArray(j?.guides) ? j.guides : []; }).catch(() => { if (!dead) guidesRef.current = []; });
    return () => { dead = true; };
  }, [submissionId, recipients, status]);
  const [autoBusy, setAutoBusy] = useState(false);
  const [autoNotes, setAutoNotes] = useState<string[]>([]);
  const [autoIds, setAutoIds] = useState<string[]>([]);   // what the last Auto-place added, so one click can take it back
  const autoPlace = useCallback(async () => {
    if (!submissionId || !recipients?.length) return;
    setAutoBusy(true); setAutoNotes([]);
    try {
      const h: Record<string, string> = { 'Content-Type': 'application/json' };
      if (authTokenRef.current) h.Authorization = `Bearer ${authTokenRef.current}`;
      const r = await fetch('/api/crm/esign-autoplace', { method: 'POST', headers: h, body: JSON.stringify({ submission_id: submissionId, signers: recipients.map(x => ({ key: x.key, role: x.role })), names: true }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { onToast?.(j.error || 'Could not read where the blanks are — place the fields by hand'); return; }
      const incoming = (Array.isArray(j.fields) ? j.fields : []) as { page: number; fx: number; fy: number; fw: number; type: string; size?: number; signerKey: string; label?: string; optional?: boolean }[];
      const next = [...fieldsRef.current];
      const addedIds: string[] = [];
      let added = 0, initials = 0;
      for (const f of incoming) {
        const rec = recByKey.get(f.signerKey); if (!rec) continue;
        if (next.some(o => o.type === f.type && o.signerKey === f.signerKey && o.page === f.page && Math.abs(o.fx - f.fx) < 0.03 && Math.abs(o.fy - f.fy) < 0.02)) continue;
        next.push({ id: nextId(), page: f.page, fx: f.fx, fy: f.fy, fw: f.fw, value: '', size: f.size || 11, type: f.type as Field['type'], label: f.label, optional: f.optional,
          signerRole: rec.role, signerKey: rec.key, signerEmail: rec.email.trim().toLowerCase(), signerName: rec.name.trim() });
        addedIds.push(next[next.length - 1].id);
        added++; if (f.type === 'initial') initials++;
      }
      setFields(next);
      setAutoIds(addedIds);
      setAutoNotes(Array.isArray(j.warnings) ? j.warnings.slice(0, 6) : []);
      onToast?.(j.unreadable ? '📄 This looks like a scan — place the spots by hand with the tools' : added ? `✨ Placed ${added} spot${added === 1 ? '' : 's'}${initials ? ` (${initials} initials)` : ''} — check them, then drag any that need a nudge` : incoming.length ? 'Those spots are already placed' : 'Found no printed blanks to place — use the tools to place them by hand');
    } catch { onToast?.('Could not read the document — place the fields by hand'); }
    finally { setAutoBusy(false); }
  }, [submissionId, recipients, recByKey, onToast]);
  // Remember where the spots are for THIS form (same PDF → same layout next time, applied to whoever signs). Opt-in, separate from the form templates.
  const [layoutSaved, setLayoutSaved] = useState(false);
  const saveLayout = useCallback(async () => {
    if (!submissionId || !recipients?.length) return;
    const mine = fieldsRef.current.filter(f => ['signature', 'initial', 'date', 'text'].includes(f.type) && f.signerKey && recByKey.has(f.signerKey)).map(f => {
      const rec = recByKey.get(f.signerKey!)!;
      return { page: f.page, fx: f.fx, fy: f.fy, fw: f.fw, type: f.type, size: f.size, label: f.label, optional: f.optional, signerRole: rec.role, slot: recipients.filter(r => r.role === rec.role).findIndex(r => r.key === rec.key) };
    });
    if (!mine.length) { onToast?.('Place some spots first'); return; }
    const h: Record<string, string> = { 'Content-Type': 'application/json' };
    if (authTokenRef.current) h.Authorization = `Bearer ${authTokenRef.current}`;
    const r = await fetch('/api/crm/esign-autoplace', { method: 'POST', headers: h, body: JSON.stringify({ submission_id: submissionId, save_layout: true, fields: mine }) });
    const j = await r.json().catch(() => ({}));
    if (r.ok) { setLayoutSaved(true); onToast?.(`💾 Layout saved (${j.count} spots) — Auto-place will use it next time this form comes up`); } else onToast?.(j.error || 'Could not save the layout');
  }, [submissionId, recipients, recByKey, onToast]);
  const undoAuto = useCallback(() => {
    const gone = new Set(autoIds);
    setFields(fs => fs.filter(f => !gone.has(f.id)));
    setAutoIds([]); setAutoNotes([]); setSelected(null);
  }, [autoIds]);
  // The first time the field step opens on a document with nothing placed, do it for them — it is one click to undo.
  const autoRan = useRef(false);
  useEffect(() => {
    if (autoRan.current || !keysEnabled || status !== 'ready' || !submissionId || !recipients?.length) return;
    const t = setTimeout(() => {
      if (autoRan.current) return;
      autoRan.current = true;
      if (fieldsRef.current.length === 0) autoPlace();
    }, 1500);
    return () => clearTimeout(t);
  }, [keysEnabled, status, submissionId, recipients, autoPlace]);
  // Every spot a signer has to complete, in reading order — what ◀ ▶ steps through.
  const navList = React.useMemo(() => fields
    .filter(f => ['signature', 'initial', 'date', 'text', 'check'].includes(f.type) && (!recipients?.length || !f.signerKey || recByKey.has(f.signerKey)))
    .sort((a, b) => a.page - b.page || Math.round(a.fy * 200) - Math.round(b.fy * 200) || a.fx - b.fx), [fields, recipients, recByKey]);
  const navIdx = navList.findIndex(f => f.id === selected);
  const jumpField = useCallback((dir: 1 | -1) => {
    if (!navList.length) return;
    // Nothing selected yet: start from the page being read, so "next" means the next spot below where they are.
    const from = navIdx >= 0 ? navIdx : (dir === 1 ? navList.findIndex(f => f.page >= activePage) - 1 : navList.length);
    const to = ((from + dir) % navList.length + navList.length) % navList.length;
    const f = navList[to];
    setSelected(f.id); setActivePage(f.page);
    requestAnimationFrame(() => (pagesRef.current?.querySelector(`[data-fid="${f.id}"]`) as HTMLElement | null)?.scrollIntoView({ behavior: 'auto', block: 'center', inline: 'center' }));
  }, [navList, navIdx, activePage]);
  const navBar = navList.length ? (
    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
      <button onClick={() => jumpField(-1)} title="Previous spot" aria-label="Previous spot"
        style={{ flex: 1, minHeight: isMobile ? 44 : 34, borderRadius: 8, border: '1px solid #e5e7eb', background: '#fff', color: '#374151', fontSize: 13, fontWeight: 700, cursor: 'pointer', fontFamily: "'DM Sans',sans-serif" }}>◀</button>
      <span style={{ flex: 1.6, textAlign: 'center', fontSize: 12, fontWeight: 700, color: '#6b7280', whiteSpace: 'nowrap' }}>{navIdx >= 0 ? `${navIdx + 1} of ${navList.length}` : `${navList.length} spot${navList.length === 1 ? '' : 's'}`}</span>
      <button onClick={() => jumpField(1)} title="Next spot" aria-label="Next spot"
        style={{ flex: 1, minHeight: isMobile ? 44 : 34, borderRadius: 8, border: '1px solid #e5e7eb', background: '#fff', color: '#374151', fontSize: 13, fontWeight: 700, cursor: 'pointer', fontFamily: "'DM Sans',sans-serif" }}>▶</button>
    </div>
  ) : null;
  const autoBtn = recipients?.length && submissionId ? (
    <button onClick={autoPlace} disabled={autoBusy} title="Read the printed blanks on this document and drop initials, signatures, dates, printed names and titles into them for the signers above"
      style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8, width: '100%', minHeight: isMobile ? 44 : undefined, padding: '10px 10px', borderRadius: 9, cursor: autoBusy ? 'default' : 'pointer', fontSize: 12.5, fontWeight: 800, fontFamily: "'DM Sans',sans-serif",
        border: '1px solid #e6d3a2', background: '#fffdf6', color: '#a06a12', opacity: autoBusy ? .6 : 1 }}>
      {autoBusy ? 'Reading the form…' : '✨ Auto-place spots'}
    </button>
  ) : null;
  const saveLayoutBtn = recipients?.length && submissionId && fields.some(f => f.signerKey) ? (
    <button onClick={saveLayout} title="Remember these spots for this form, so Auto-place puts them back next time"
      style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6, width: '100%', minHeight: isMobile ? 44 : undefined, marginTop: 6, padding: '8px 10px', borderRadius: 9, cursor: 'pointer', fontSize: 12, fontWeight: 700, fontFamily: "'DM Sans',sans-serif", border: '1px solid #e5e7eb', background: '#fff', color: '#6b7280' }}>
      {layoutSaved ? '✓ Layout saved' : '💾 Remember this layout'}
    </button>
  ) : null;
  const undoAutoBtn = autoIds.length ? (
    <button onClick={undoAuto} title="Remove the spots Auto-place just added"
      style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6, width: '100%', minHeight: isMobile ? 44 : undefined, marginTop: 6, padding: '8px 10px', borderRadius: 9, cursor: 'pointer', fontSize: 12, fontWeight: 700, fontFamily: "'DM Sans',sans-serif", border: '1px solid #e5e7eb', background: '#fff', color: '#6b7280' }}>
      ↶ Undo auto-place ({autoIds.length})
    </button>
  ) : null;

  // One field tool, drawn as a tile in the left rail.
  const tile = (t: typeof tool, glyph: string, label: string) => (
    <button key={t} onClick={() => setTool(t)} title={label}
      style={{ display: 'flex', alignItems: 'center', gap: 8, width: '100%', padding: '9px 10px', borderRadius: 9, cursor: 'pointer',
        fontSize: 12.5, fontWeight: 700, fontFamily: "'DM Sans',sans-serif", textAlign: 'left',
        border: tool === t ? '2px solid #c9922c' : '1px solid #e5e7eb',
        background: tool === t ? '#fdf6e9' : '#fff', color: tool === t ? '#a06a12' : '#374151' }}>
      <span style={{ width: 17, textAlign: 'center', fontSize: 13, flexShrink: 0 }}>{glyph}</span>
      <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{label}</span>
    </button>
  );
  const railGroup = (label: string, items: React.ReactNode[]) => (
    <div style={{ marginBottom: 14 }}>
      <div style={{ fontSize: 11, fontWeight: 800, letterSpacing: .5, textTransform: 'uppercase', color: '#9ca3af', marginBottom: 6 }}>{label}</div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>{items}</div>
    </div>
  );
  // The same tool as a compact, thumb-sized tile for the phone toolbar (icon over label).
  const mobileTile = (t: typeof tool, glyph: string, label: string) => (
    <button key={t} onClick={() => setTool(t)} title={label}
      style={{ flexShrink: 0, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 2,
        minWidth: 58, minHeight: 50, padding: '5px 8px', borderRadius: 10, cursor: 'pointer', fontFamily: "'DM Sans',sans-serif",
        border: tool === t ? '2px solid #c9922c' : '1px solid #e5e7eb', background: tool === t ? '#fdf6e9' : '#fff', color: tool === t ? '#a06a12' : '#374151' }}>
      <span style={{ fontSize: 17, lineHeight: 1 }}>{glyph}</span>
      <span style={{ fontSize: 10.5, fontWeight: 700 }}>{label}</span>
    </button>
  );

  const actionBtn: React.CSSProperties = {
    padding: isMobile ? '11px 14px' : '8px 16px', minHeight: isMobile ? 44 : undefined, whiteSpace: 'nowrap',
    fontSize: 13, fontWeight: 700, borderRadius: 8, cursor: 'pointer', fontFamily: "'DM Sans',sans-serif",
  };

  // Delegate the Letter of Intent to Purchase to its dynamic builder, regardless of
  // which surface opened it — so it's never filled as flat overlay fields.
  if (leaseValues && subIdRef.current) {
    return (
      <LeaseDraftModal
        initialValues={leaseValues}
        authToken={authToken}
        onToast={m => onToast?.(m)}
        onClose={onClose}
        onCreate={async (v) => {
          const r = await fetch('/api/crm/lease-draft', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json', ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}) },
            body: JSON.stringify({ submission_id: subIdRef.current, values: v }),
          });
          const j = await r.json().catch(() => ({}));
          if (!r.ok) { onToast?.(j.error || 'Could not regenerate the lease'); return; }
          onToast?.('✓ Lease regenerated');
          onSaved?.();
          onClose();
        }}
      />
    );
  }

  if (isLoi) {
    return (
      <LoiBuilder
        formId={form.id}
        name={form.name}
        spec={isLoiLease ? leaseSpec(assetFromFormName(templateName)) : LOI_PURCHASE_SPEC}
        submissionId={submissionId}
        listingId={listingId}
        dealId={dealId}
        deals={deals}
        businessUnit={businessUnit ?? 'commercial'}
        authToken={authToken}
        prefill={{
          agentName: fieldPrefill?.agent_name,
          agentEmail: fieldPrefill?.agent_email,
          agentPhone: fieldPrefill?.agent_phone,
          propertyAddress: fieldPrefill?.property,
          purchaser: fieldPrefill?.purchaser,
        }}
        onToast={m => onToast?.(m)}
        onClose={onClose}
        onSaved={() => onSaved?.()}
      />
    );
  }

  return (
    <div style={{ position: 'fixed', inset: 0, background: 'rgba(17,17,17,.55)', zIndex: 1000, display: 'flex', flexDirection: 'column' }}>
      {/* Toolbar — on a phone the title + close sit on their own row so ✕ is always
          reachable, and the actions scroll horizontally underneath. */}
      <div style={{ background: '#fff', borderBottom: '1px solid #eef0f2', padding: isMobile ? '9px 12px' : '10px 18px', display: 'flex', flexDirection: isMobile ? 'column' : 'row', alignItems: isMobile ? 'stretch' : 'center', gap: isMobile ? 8 : 12, flexWrap: isMobile ? 'nowrap' : 'wrap', flexShrink: 0, paddingTop: isMobile ? 'calc(9px + env(safe-area-inset-top))' : undefined }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          {onBack && (
            <button onClick={onBack} title="Back to Set Up Envelope"
              style={{ background: 'none', border: 'none', cursor: 'pointer', color: '#6b7280', fontSize: 13, fontWeight: 700, padding: 0, whiteSpace: 'nowrap', fontFamily: "'DM Sans',sans-serif" }}>
              ‹ Set Up Envelope
            </button>
          )}
          {onBack && <span style={{ color: '#d1d5db', fontSize: 13 }}>›</span>}
          <div style={{ fontFamily: "'Cormorant Garamond',serif", fontSize: isMobile ? 17 : 20, fontWeight: 600, color: '#1a1a1a', marginRight: isMobile ? 0 : 8, flex: isMobile ? 1 : undefined, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{onBack ? 'Add Fields' : form.name}</div>
          {isMobile && (
            <>
              <button onClick={() => setZoom(z => (z === 'fit' ? 'full' : 'fit'))} aria-label="Toggle zoom"
                style={{ ...actionBtn, background: '#fff', color: '#374151', border: '1px solid #e5e7eb', flexShrink: 0 }}>
                {zoom === 'fit' ? '🔍 100%' : '🔍 Fit'}
              </button>
              <button onClick={requestClose} aria-label="Close"
                style={{ background: '#f3f4f6', border: 'none', borderRadius: 8, width: 44, height: 44, cursor: 'pointer', fontSize: 18, color: '#6b7280', flexShrink: 0 }}>✕</button>
            </>
          )}
        </div>


        <div
          style={isMobile
            ? { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }
            : { marginLeft: 'auto', display: 'flex', gap: 8, alignItems: 'center' }}>
          {isMobile && status === 'ready' && (
            <button onClick={() => setToolsOpen(o => !o)} aria-pressed={toolsOpen} title="Add or move signature, date, text and checkbox spots on this document"
              style={{ ...actionBtn, background: toolsOpen ? '#fdf6e9' : '#fff', color: '#a06a12', border: '1px solid #f0e2c4', flexShrink: 0 }}>{toolsOpen ? '✕ Fields' : '🛠 Fields'}</button>
          )}
          {live.status !== 'off' && (
            <span title={live.status === 'live' ? 'Live — everyone with this form open sees changes as they are made. Nothing is saved to the deal until someone clicks Save.' : live.status === 'denied' ? 'Live editing is not available for you on this form' : 'Connecting…'}
              style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, fontWeight: 600, color: '#6b7280', flexShrink: 0, fontFamily: "'DM Sans',sans-serif" }}>
              <span style={{ width: 8, height: 8, borderRadius: '50%', background: live.status === 'live' ? '#16a34a' : live.status === 'connecting' ? '#d97706' : '#dc2626' }} />
              {live.status === 'live' ? (live.peers.length ? `Live · ${live.peers.length + 1} here` : 'Live') : live.status === 'denied' ? 'Not live' : 'Connecting…'}
              {live.peers.length > 0 && (
                <span style={{ display: 'inline-flex' }}>
                  {live.peers.slice(0, 4).map((p, i) => (
                    <span key={p.clientId} title={p.name} style={{ width: 22, height: 22, borderRadius: '50%', background: p.color, color: '#fff', fontSize: 10.5, fontWeight: 700, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', marginLeft: i ? -6 : 0, border: '2px solid #fff' }}>{p.name.slice(0, 1).toUpperCase()}</span>
                  ))}
                </span>
              )}
            </span>
          )}
          {subIdRef.current && !isMobile && <button onClick={() => setShowHistory(true)} title="Edit history — who changed what" style={{ ...actionBtn, background: '#fff', color: '#6b7280', border: '1px solid #e5e7eb', flexShrink: 0 }}>🕘 History{edits.length ? ` (${edits.length})` : ''}</button>}
          {isAdmin && !isMobile && !imported && !onSend && <button onClick={saveTemplate} disabled={busy} title="Admin: save where the fields are on this form as the standard layout every new copy starts from. This does not save your answers — use Save for that." style={{ ...actionBtn, background: '#fff', color: '#a06a12', border: '1px solid #f0e2c4' }}>💾 Save field layout</button>}
          {!listingId && deals && deals.length > 0 && (
            <select value={dealSel} onChange={e => setDealSel(e.target.value)} title="Link this document to a deal"
              style={{ padding: isMobile ? '11px 10px' : '8px 10px', minHeight: isMobile ? 44 : undefined, fontSize: 13, borderRadius: 8, border: '1px solid #e5e7eb', background: '#fff', color: '#374151', maxWidth: 230, flexShrink: 0, fontFamily: "'DM Sans',sans-serif" }}>
              <option value="">— Link to a deal —</option>
              {deals.map(d => <option key={d.id} value={d.id}>{[d.client, d.property].filter(Boolean).join(' · ') || 'Deal'}</option>)}
            </select>
          )}
          {autoOn && (autoState || cantSave) && <span style={{ fontSize: 12, fontWeight: 600, whiteSpace: 'nowrap', color: autoState === 'error' || cantSave ? '#b91c1c' : '#6b7280' }}>{cantSave ? 'View only — only its creator or an admin can save changes' : autoState === 'saving' ? 'Saving…' : autoState === 'saved' ? '✓ Saved automatically' : 'Autosave failed — press Save'}</span>}
          {!onSend && <button onClick={saveToDeal} disabled={busy} style={{ ...actionBtn, background: '#fff', color: '#166534', border: '1px solid #bbf7d0' }}>{busy ? '…' : (dealSel ? '💾 Save to deal' : listingId ? '💾 Save to property' : '💾 Save')}</button>}
          {!onSend && <button onClick={async () => { if (await saveToDeal() && subIdRef.current) setEmailDocId(subIdRef.current); }} disabled={busy} title="Save, then email the PDF as an attachment" style={{ ...actionBtn, background: '#fff', color: '#a06a12', border: '1px solid #f0e2c4' }}>✉ Email</button>}
          <button onClick={download} disabled={busy} style={{ ...actionBtn, background: onSend ? '#fff' : '#c9922c', color: onSend ? '#6b7280' : '#fff', border: onSend ? '1px solid #e5e7eb' : 'none' }}>{busy ? 'Working…' : '⬇ Download'}</button>
          {onSend && <button onClick={sendNow} disabled={busy} style={{ ...actionBtn, background: '#c9922c', color: '#fff', border: 'none' }}>{busy ? 'Working…' : 'Review & Send →'}</button>}
          {!isMobile && <button onClick={requestClose} aria-label="Close" style={{ background: '#f3f4f6', border: 'none', borderRadius: 8, width: 34, height: 34, cursor: 'pointer', fontSize: 16, color: '#6b7280' }}>✕</button>}
        </div>
      </div>

      {/* Mobile: be honest that precise field placement wants a bigger screen */}
      {isMobile && toolsOpen && noticeOpen && status === 'ready' && (
        <div style={{ background: '#fffdf6', borderBottom: '1px solid #f0e2c4', padding: '10px 12px', display: 'flex', gap: 10, alignItems: 'flex-start', flexShrink: 0 }}>
          <span style={{ fontSize: 15, lineHeight: 1.3 }}>💡</span>
          <div style={{ flex: 1, fontSize: 12.5, color: '#7c5a12', lineHeight: 1.45, fontFamily: "'DM Sans',sans-serif" }}>
            Pick a tool below and tap the document to drop a field. Tap <strong>🔍 100%</strong> up top for a bigger page and precise spots, then drag a field’s handle to fine-tune. (A desktop gives you more room, but it all works here.)
          </div>
          <button onClick={() => setNoticeOpen(false)} aria-label="Dismiss"
            style={{ background: 'none', border: 'none', color: '#a08a52', fontSize: 15, cursor: 'pointer', width: 32, height: 32, flexShrink: 0 }}>✕</button>
        </div>
      )}

      {/* Phone field toolbar — there isn't width for the desktop rail, so the same
          controls sit in a horizontal strip: pick who the field is for, pick a tool,
          then tap the document to drop it (drag ✥ to nudge, ⤡ to resize). */}
      {isMobile && toolsOpen && status === 'ready' && (
        <div style={{ background: '#fff', borderBottom: '1px solid #eef0f2', padding: '8px 10px', display: 'flex', flexDirection: 'column', gap: 7, flexShrink: 0 }}>
          {recipients?.length ? (
            <select value={sigKey} onChange={e => setSigKey(e.target.value)} aria-label="Place fields for which signer"
              style={{ width: '100%', boxSizing: 'border-box', padding: '10px', minHeight: 44, fontSize: 13.5, fontWeight: 700, borderRadius: 9, border: `2px solid ${activeRec?.color ?? '#e5e7eb'}`, background: `${activeRec?.color ?? '#000'}14`, color: activeRec?.color ?? '#374151', fontFamily: "'DM Sans',sans-serif" }}>
              {recipients.map((r, i) => <option key={r.key} value={r.key}>Placing for {i + 1}. {r.name || r.email || `Signer ${i + 1}`}</option>)}
            </select>
          ) : (
            <select value={sigRole} onChange={e => setSigRole(e.target.value)} aria-label="Which party fills this field"
              style={{ width: '100%', boxSizing: 'border-box', padding: '10px', minHeight: 44, fontSize: 13.5, borderRadius: 9, border: '1px solid #e5e7eb', background: '#fff', color: '#374151', fontFamily: "'DM Sans',sans-serif" }}>
              <option value="client">For: Client</option>
              <option value="landlord">For: Landlord</option>
              <option value="agent">For: Agent</option>
            </select>
          )}
          {autoBtn}{undoAutoBtn}{saveLayoutBtn}
          {autoNotes.length > 0 && <div style={{ fontSize: 11.5, lineHeight: 1.4, color: '#92400e', background: '#fffbeb', border: '1px solid #fde68a', borderRadius: 8, padding: '7px 9px' }}>{autoNotes.map((n, i) => <div key={i}>• {n}</div>)}</div>}
          {navBar}
          <div style={{ display: 'flex', gap: 6, overflowX: 'auto', WebkitOverflowScrolling: 'touch', paddingBottom: 2 }}>
            {mobileTile('select', '↖︎', 'Move')}
            {mobileTile('signature', '✒', 'Sign')}
            {mobileTile('initial', '✎', 'Initials')}
            {mobileTile('date', '📅', 'Date')}
            {mobileTile('text', 'T', 'Text')}
            {mobileTile('check', '☑', 'Check')}
            {mobileTile('strike', 'S̶', 'Strike')}
            {mobileTile('insert', '＋', 'Insert')}
            {mobileTile('note', '💬', 'Note')}
          </div>
          <div style={{ fontSize: 11.5, lineHeight: 1.35, color: tool !== 'select' ? '#a06a12' : '#9ca3af', fontWeight: tool !== 'select' ? 700 : 400 }}>
            {tool !== 'select'
              ? `Tap the document to drop a ${tool === 'signature' ? 'signature' : tool === 'initial' ? 'initials' : tool === 'date' ? 'date' : tool === 'check' ? 'checkbox' : tool === 'strike' ? 'strikethrough' : tool === 'insert' ? 'redline insertion' : tool === 'note' ? 'margin note' : 'text'} — tap 🔍 100% for a precise spot.`
              : `${fields.length} field${fields.length === 1 ? '' : 's'} placed · pick a tool above, or tap a field to move / resize it.`}
          </div>
        </div>
      )}

      {/* Fields rail (desktop) · document · page navigator. */}
      <div style={{ flex: 1, minHeight: 0, display: 'flex' }}>

      {!isMobile && (
        <div style={{ width: 226, flexShrink: 0, background: '#fff', borderRight: '1px solid #eef0f2', overflowY: 'auto', padding: '16px 14px' }}>
          <div style={{ fontFamily: "'Cormorant Garamond',serif", fontSize: 20, fontWeight: 700, color: '#111', marginBottom: 12 }}>Fields</div>

          {/* Who the next field belongs to — the one choice that changes what a click does. */}
          <div style={{ fontSize: 11, fontWeight: 800, letterSpacing: .5, textTransform: 'uppercase', color: '#9ca3af', marginBottom: 6 }}>{recipients?.length ? 'Placing for' : 'Signer'}</div>
          {recipients?.length ? (
            <select value={sigKey} onChange={e => setSigKey(e.target.value)} title="Whose signature, initials or date the next field is for"
              style={{ width: '100%', boxSizing: 'border-box', padding: '9px 10px', fontSize: 13, fontWeight: 700, borderRadius: 9, border: `2px solid ${activeRec?.color ?? '#e5e7eb'}`, background: `${activeRec?.color ?? '#000'}14`, color: activeRec?.color ?? '#374151', fontFamily: "'DM Sans',sans-serif", marginBottom: 16 }}>
              {recipients.map((r, i) => <option key={r.key} value={r.key}>{i + 1}. {r.name || r.email || `Signer ${i + 1}`}</option>)}
            </select>
          ) : (
            <select value={sigRole} onChange={e => setSigRole(e.target.value)} title="Which party will fill this signature/initial/date field"
              style={{ width: '100%', boxSizing: 'border-box', padding: '9px 10px', fontSize: 13, borderRadius: 9, border: '1px solid #e5e7eb', background: '#fff', color: '#374151', fontFamily: "'DM Sans',sans-serif", marginBottom: 16 }}>
              <option value="client">Client</option>
              <option value="landlord">Landlord</option>
              <option value="agent">Agent</option>
            </select>
          )}

          {autoBtn && <div style={{ marginBottom: 16 }}>{autoBtn}{undoAutoBtn}{saveLayoutBtn}{autoNotes.length > 0 && (
            <div style={{ marginTop: 8, fontSize: 11, lineHeight: 1.4, color: '#92400e', background: '#fffbeb', border: '1px solid #fde68a', borderRadius: 8, padding: '7px 9px' }}>
              {autoNotes.map((n, i) => <div key={i} style={{ marginTop: i ? 4 : 0 }}>• {n}</div>)}
            </div>)}</div>}
          {railGroup('Signature', [
            tile('signature', '✒', 'Signature'),
            tile('initial', '✎', 'Initials'),
            tile('date', '📅', 'Date signed'),
          ])}
          {railGroup('Inputs', [
            tile('text', 'T', 'Text'),
            tile('check', '☑', 'Checkbox'),
          ])}
          {railGroup('Redline', [
            tile('strike', '―', 'Line (strike)'),
            tile('insert', '＋', 'Insert text'),
            tile('note', '💬', 'Margin note'),
          ])}
          {railGroup('Edit', [
            tile('select', '↖︎', 'Select / move'),
            ...(deletedStack.length ? [
              <button key="undo" onClick={undoDelete} title="Put back the last field you deleted (⌘Z)"
                style={{ display: 'flex', alignItems: 'center', gap: 8, width: '100%', padding: '9px 10px', borderRadius: 9, cursor: 'pointer', fontSize: 12.5, fontWeight: 700, fontFamily: "'DM Sans',sans-serif", textAlign: 'left', border: '1px solid #e5e7eb', background: '#fff', color: '#374151' }}>
                <span style={{ width: 17, textAlign: 'center' }}>↶</span>Undo delete ({deletedStack.length})
              </button>] : []),
            ...(!imported && form.id ? [
              <button key="restore" onClick={restoreTemplateFields} title="Add back any field from the standard form layout that is missing from this document"
                style={{ display: 'flex', alignItems: 'center', gap: 8, width: '100%', padding: '9px 10px', borderRadius: 9, cursor: 'pointer', fontSize: 12.5, fontWeight: 700, fontFamily: "'DM Sans',sans-serif", textAlign: 'left', border: '1px solid #e5e7eb', background: '#fff', color: '#374151' }}>
                <span style={{ width: 17, textAlign: 'center' }}>⟲</span>Restore deleted fields
              </button>] : []),
          ])}

          <div style={{ marginTop: 14, paddingTop: 12, borderTop: '1px solid #f1f2f4' }}>
            <div style={{ fontSize: 11, fontWeight: 800, letterSpacing: .5, textTransform: 'uppercase', color: '#9ca3af', marginBottom: 7 }}>Text format</div>
            <RtFormatButtons compact />
          </div>

          {navBar && <div style={{ marginTop: 14 }}><div style={{ fontSize: 11, fontWeight: 800, letterSpacing: .5, textTransform: 'uppercase', color: '#9ca3af', marginBottom: 6 }}>Go to spot</div>{navBar}</div>}

          <div style={{ marginTop: 16, fontSize: 11.5, color: '#9ca3af', lineHeight: 1.5 }}>
            {fields.length} field{fields.length === 1 ? '' : 's'} placed.<br />
            {tool !== 'select' ? 'Click the page to drop one.' : 'Drag by the handle, ✕ to delete.'}
            {fields.some(f => isRedline(f.type)) && <div style={{ marginTop: 8, color: RED }}>Redline marks print on the saved &amp; downloaded PDF. Signers always get the clean copy.</div>}
          </div>
        </div>
      )}

      {/* alignItems must not be `center` while the page overflows: a centered flex item
          overflows on BOTH sides and the leading half becomes unreachable by scrolling.
          'fit' never overflows, so it keeps the centring. */}
      <div ref={pagesRef} onScroll={onPagesScroll} style={{ flex: 1, overflow: 'auto', WebkitOverflowScrolling: 'touch', padding: isMobile ? '12px 6px calc(24px + env(safe-area-inset-bottom))' : '22px 12px', display: 'flex', flexDirection: 'column', alignItems: zoom === 'full' ? 'flex-start' : 'center' }}>
        {status === 'loading' && <div style={{ color: '#e5e7eb', padding: 60 }}>Loading document…</div>}
        {status === 'error' && <div style={{ color: '#fca5a5', padding: 60 }}>Couldn’t open this document.</div>}
        {/* 'fit' fills the pane but caps at RENDER_W, so a wide screen still lands on
            exactly 850 as before; 'full' pins it there and lets the pane scroll. */}
        <div
          style={{
            display: 'flex', flexDirection: 'column', alignItems: 'center', gap: isMobile ? 12 : 18,
            ...(zoom === 'full'
              ? { width: RENDER_W, flex: '0 0 auto' }
              : { width: '100%', maxWidth: RENDER_W }),
          }}>
        {pages.map(pd => {
          // Field boxes are positioned in page fractions, so they follow the container
          // for free. Font sizes are the one px-denominated part, so they're expressed
          // in cqw — a share of the page's own rendered width — and the layout engine
          // keeps them in step at every size. At 850px this reproduces the old
          // `f.size * (850/pw) * 0.85` px exactly, so desktop output is unchanged.
          const cqw = (pts: number) => `${(pts / pd.pw * 100).toFixed(4)}cqw`;
          return (
          <div key={pd.num} onClick={e => onPageClick(e, pd)}
            data-pdf-page={pd.num}
            style={{ position: 'relative', width: '100%', aspectRatio: `${pd.pw}/${pd.ph}`, containerType: 'inline-size', background: '#fff', boxShadow: '0 2px 12px rgba(0,0,0,.25)', cursor: tool === 'select' ? 'default' : 'crosshair' }}>
            <PageCanvas pageNum={pd.num} pdfRef={pdfRef} />
            {fields.filter(f => f.page === pd.num).map(f => {
              const isSel = selected === f.id;
              const lock = lockOf(f.id);   // a teammate is in this blank right now
              const isCheck = f.type === 'check';
              const isSig = f.type === 'signature' || f.type === 'initial' || f.type === 'date';
              // Pin the box BOTTOM to the detected underline (fy) via translateY(-100%),
              // and keep it one tight line tall so adjacent blanks don't merge into a block.
              // The 11px floor keeps the box tappable once the page scales down.
              const em = FORM_FONT_SIZE * 0.85;
              if (isRedline(f.type)) {
                const isNote = f.type === 'note', isStrike = f.type === 'strike';
                const hsz = isMobile ? 26 : 17;
                const rows = isNote ? Math.max(2, (f.value || '').split('\n').reduce((n, l) => n + Math.max(1, Math.ceil(l.length / Math.max(8, Math.floor(f.fw * pd.pw / (em * 0.5))))), 0)) : 1;
                return (
                  <div key={f.id}
                    onMouseDown={e => onDragStart(e, f)} onTouchStart={e => onTouchDragStart(e, f)}
                    onMouseEnter={() => setHovered(f.id)} onMouseLeave={() => setHovered(h => (h === f.id ? null : h))}
                    title={isStrike ? 'Strikethrough — drag over the text to delete' : isNote ? 'Margin note' : 'Inserted text'}
                    style={{ position: 'absolute', left: `${f.fx * 100}%`, top: `${f.fy * 100}%`, width: `${f.fw * 100}%`, boxSizing: 'border-box',
                      ...(isNote ? { background: 'rgba(255,245,157,.95)', border: '1px solid #c99a1a', borderRadius: 3, padding: 2, boxShadow: '0 1px 3px rgba(0,0,0,.25)' }
                        : { height: `max(11px, ${cqw(em * 1.1)})`, transform: 'translateY(-100%)', background: isStrike ? (isSel ? 'rgba(0,0,0,.05)' : 'transparent') : 'rgba(217,38,38,.06)' }),
                      outline: isSel ? `1.5px solid ${RED}` : 'none', touchAction: isSel ? 'none' : undefined, cursor: 'move' }}>
                    {isStrike && <div style={{ position: 'absolute', left: 0, right: 0, top: '45%', borderTop: `2px solid ${f.color === 'black' ? '#111' : RED}`, pointerEvents: 'none' }} />}
                    {f.type === 'insert' && (
                      <input id={`rl-${f.id}`} value={f.value} onChange={e => updateVal(f.id, e.target.value)} placeholder="Inserted text"
                        onFocus={() => setSelected(f.id)} onMouseDown={e => e.stopPropagation()} onTouchStart={e => e.stopPropagation()}
                        style={{ width: '100%', height: '100%', border: 'none', outline: 'none', background: 'transparent', padding: '0 2px', margin: 0, boxSizing: 'border-box',
                          color: RED, textDecoration: 'underline', fontSize: cqw(em), fontFamily: 'Helvetica, Arial, sans-serif' }} />
                    )}
                    {isNote && (
                      <textarea id={`rl-${f.id}`} value={f.value} onChange={e => updateVal(f.id, e.target.value)} placeholder="Comment…" rows={rows}
                        onFocus={() => setSelected(f.id)} onMouseDown={e => e.stopPropagation()} onTouchStart={e => e.stopPropagation()}
                        style={{ display: 'block', width: '100%', resize: 'none', border: 'none', outline: 'none', background: 'transparent', padding: 0, margin: 0, boxSizing: 'border-box',
                          color: '#3a2a00', fontSize: cqw(em), lineHeight: 1.2, fontFamily: 'Helvetica, Arial, sans-serif' }} />
                    )}
                    {(isSel || hovered === f.id || isMobile) && (
                      <div onMouseDown={e => onDragStart(e, f)} onTouchStart={e => onTouchDragStart(e, f, true)} title="Drag to move" aria-label="Move mark"
                        style={{ position: 'absolute', top: -hsz / 2 - 2, left: -hsz / 2 - 2, width: hsz, height: hsz, borderRadius: '50%', background: RED, color: '#fff', cursor: 'move', touchAction: 'none',
                          display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: isMobile ? 13 : 9, lineHeight: 1, userSelect: 'none', zIndex: 2 }}>✥</div>
                    )}
                    {(isSel || hovered === f.id || isMobile) && (
                      <div onMouseDown={e => onResizeStart(e, f)} onTouchStart={e => onTouchResizeStart(e, f)} title={isStrike ? 'Drag to lengthen or shorten the line' : 'Drag right to widen, down for bigger text'} aria-label="Resize mark"
                        style={{ position: 'absolute', bottom: -hsz / 2 - 2, right: -hsz / 2 - 2, width: hsz, height: hsz, borderRadius: '50%', background: '#2563eb', color: '#fff', cursor: 'nwse-resize', touchAction: 'none',
                          display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: isMobile ? 13 : 10, lineHeight: 1, userSelect: 'none', zIndex: 2 }}>⤡</div>
                    )}
                    {isSel && isStrike && (
                      <button onClick={e => { e.stopPropagation(); setFields(fs => fs.map(x => x.id === f.id ? { ...x, color: x.color === 'black' ? 'red' : 'black' } : x)); }}
                        onMouseDown={e => e.stopPropagation()} onTouchStart={e => e.stopPropagation()} aria-label="Toggle line colour" title={f.color === 'black' ? 'Black line — click for red' : 'Red line — click for black'}
                        style={{ position: 'absolute', top: -hsz / 2 - 2, right: hsz / 2 + 4, width: hsz, height: hsz, borderRadius: '50%', border: '2px solid #fff', boxShadow: '0 0 0 1px #9ca3af', background: f.color === 'black' ? '#111' : RED, cursor: 'pointer', padding: 0, zIndex: 2 }} />
                    )}
                    {isSel && (
                      <button onClick={e => { e.stopPropagation(); delField(f.id); }} onMouseDown={e => e.stopPropagation()} onTouchStart={e => e.stopPropagation()} aria-label="Delete mark"
                        style={{ position: 'absolute', top: -hsz / 2 - 2, right: -hsz / 2 - 2, width: hsz, height: hsz, borderRadius: '50%', border: 'none', background: '#ef4444', color: '#fff', fontSize: isMobile ? 13 : 10, cursor: 'pointer', lineHeight: `${hsz}px`, padding: 0, zIndex: 2 }}>✕</button>
                    )}
                  </div>
                );
              }
              if (isSig) {
                const role = f.signerRole || 'client';
                const rec = f.signerKey ? recByKey.get(f.signerKey) : undefined;
                const rc = rec?.color ?? (role === 'landlord' ? '#2563eb' : role === 'agent' ? '#16a34a' : '#c9922c');
                const who = rec ? (rec.name || rec.email || role) : role;
                const kind = f.type === 'signature' ? 'Signature' : f.type === 'initial' ? 'Initials' : 'Date';
                const glyph = f.type === 'signature' ? '✒' : f.type === 'initial' ? '✎' : '📅';
                return (
                  <div key={f.id} data-fid={f.id}
                    onMouseDown={e => onDragStart(e, f)} onTouchStart={e => onTouchDragStart(e, f)}
                    title={`${who} — ${kind} · filled when they sign`}
                    style={{ position: 'absolute', left: `${f.fx * 100}%`, top: `${f.fy * 100}%`, width: `${f.fw * 100}%`,
                      height: `max(16px, ${cqw(em * 1.6)})`, transform: 'translateY(-100%)', boxSizing: 'border-box', borderRadius: 3, overflow: 'hidden',
                      display: 'flex', alignItems: 'center', justifyContent: 'center', touchAction: isSel ? 'none' : undefined, cursor: 'move',
                      background: `${rc}22`, border: `1.5px dashed ${rc}`, outline: lock ? `2px solid ${lock.color}` : isSel ? `2px solid ${rc}` : 'none', pointerEvents: lock ? 'none' : undefined }}>
                    <span style={{ fontSize: `max(7px, ${cqw(6.5)})`, fontWeight: 700, color: rc, textTransform: rec ? 'none' : 'capitalize', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', padding: '0 3px', pointerEvents: 'none' }}>{glyph} {who} {kind}</span>
                    {isSel && (
                      <button onClick={e => { e.stopPropagation(); delField(f.id); }} onMouseDown={e => e.stopPropagation()} onTouchStart={e => e.stopPropagation()} aria-label="Delete field" tabIndex={-1}
                        style={{ position: 'absolute', top: isMobile ? -13 : -9, right: isMobile ? -13 : -9, width: isMobile ? 26 : 17, height: isMobile ? 26 : 17, borderRadius: '50%', border: 'none', background: '#ef4444', color: '#fff', fontSize: isMobile ? 13 : 10, cursor: 'pointer', lineHeight: isMobile ? '26px' : '17px', padding: 0 }}>✕</button>
                    )}
                  </div>
                );
              }
              const showGrip = isSel || hovered === f.id;
              return (
              <div key={f.id} data-fid={f.id}
                onMouseDown={e => onDragStart(e, f)}
                onTouchStart={e => onTouchDragStart(e, f)}
                onMouseEnter={() => setHovered(f.id)}
                onMouseLeave={() => setHovered(h => (h === f.id ? null : h))}
                style={{ position: 'absolute', left: `${f.fx * 100}%`, top: `${f.fy * 100}%`, width: `${f.fw * 100}%`,
                  height: isCheck ? `max(11px, ${f.fw * 100}cqw)` : `max(11px, ${cqw(em * 1.1)})`, transform: 'translateY(-100%)', boxSizing: 'border-box', borderRadius: 2, overflow: 'visible',
                  display: 'flex', alignItems: isCheck ? 'center' : 'flex-end', touchAction: isSel ? 'none' : undefined,
                  background: isSel ? 'rgba(201,146,44,.20)' : (isCheck ? 'rgba(37,99,235,.05)' : 'rgba(37,99,235,.07)'),
                  outline: lock ? `2px solid ${lock.color}` : isSel ? '1.5px solid #c9922c' : 'none', pointerEvents: lock ? 'none' : undefined }}>
                {lock && <span aria-hidden style={{ position: 'absolute', bottom: '100%', left: 0, marginBottom: 1, background: lock.color, color: '#fff', fontSize: 9.5, fontWeight: 700, lineHeight: 1, padding: '2px 5px', borderRadius: '3px 3px 3px 0', whiteSpace: 'nowrap', fontFamily: "'DM Sans',sans-serif", pointerEvents: 'none', zIndex: 3 }}>{lock.name} is editing</span>}
                {isCheck ? (() => {
                  // A checkbox is one click: tick or untick. It used to be a text input sized
                  // to the printed box, so a click dropped a cursor into an 8pt square and the
                  // hint text crammed inside it. Any non-empty value still stamps an "X" on save.
                  const checked = !!String(f.value ?? '').trim();
                  return (
                    <button
                      type="button"
                      role="checkbox"
                      aria-checked={checked}
                      aria-label={f.label || 'Checkbox'}
                      title={`${f.label || 'Checkbox'} — click to ${checked ? 'uncheck' : 'check'}`}
                      onClick={e => { e.stopPropagation(); updateVal(f.id, checked ? '' : '✔'); setSelected(f.id); }}
                      onMouseDown={e => e.stopPropagation()}
                      onTouchStart={e => e.stopPropagation()}
                      style={{ width: '100%', height: '100%', minWidth: 11, minHeight: 11, boxSizing: 'border-box', margin: 0, padding: 0,
                        display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer',
                        border: `1.5px solid ${checked ? FORM_INK_HEX : 'rgba(37,99,235,.55)'}`, borderRadius: 2,
                        background: checked ? 'rgba(37,99,235,.10)' : 'rgba(255,255,255,.6)',
                        color: FORM_INK_HEX, fontSize: cqw(em * 1.05), lineHeight: 1, fontWeight: 700, fontFamily: FORM_FONT_CSS }}>
                      {checked ? '✔' : ''}
                    </button>
                  );
                })() : (
                  <RichText
                    value={f.value}
                    onChange={v => updateVal(f.id, v)}
                    placeholder={f.label || ''}
                    onFocus={() => setSelected(f.id)}
                    locked={!!lock}
                    stopDrag
                    style={{ width: '100%', minHeight: `max(9px, ${cqw(em * 1.05)})`, fontSize: cqw(em), lineHeight: cqw(em * 1.05), color: FORM_INK_HEX, fontWeight: 700,
                      textAlign: 'left', padding: '0 2px', fontFamily: FORM_FONT_CSS, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}
                  />
                )}
                {/* A checkbox is about 11px on screen: corner handles would cover the whole box
                    and turn a click into a drag. Checkboxes show handles only once selected,
                    placed beside the box instead of on it (and never a resize handle). */}
                {(isCheck ? isSel : showGrip) && (
                  <div
                    onMouseDown={e => onDragStart(e, f)}
                    onTouchStart={e => onTouchDragStart(e, f, true)}
                    title="Drag to move this field"
                    aria-label="Move field"
                    style={{ position: 'absolute',
                      ...(isCheck
                        ? { top: '50%', left: -((isMobile ? 26 : 17) + 4), transform: 'translateY(-50%)' }
                        : { top: isMobile ? -13 : -9, left: isMobile ? -13 : -9 }),
                      width: isMobile ? 26 : 17, height: isMobile ? 26 : 17, borderRadius: '50%',
                      background: '#c9922c', color: '#fff', cursor: 'move', touchAction: 'none',
                      display: 'flex', alignItems: 'center', justifyContent: 'center',
                      fontSize: isMobile ? 13 : 9, lineHeight: 1, userSelect: 'none', zIndex: 2 }}>✥</div>
                )}
                {isSel && (
                  <button onClick={e => { e.stopPropagation(); delField(f.id); }}
                    onMouseDown={e => e.stopPropagation()} onTouchStart={e => e.stopPropagation()}
                    aria-label="Delete field" tabIndex={-1}
                    style={{ position: 'absolute',
                      ...(isCheck
                        ? { top: '50%', right: -((isMobile ? 26 : 17) + 4), transform: 'translateY(-50%)' }
                        : { top: isMobile ? -13 : -9, right: isMobile ? -13 : -9 }),
                      width: isMobile ? 26 : 17, height: isMobile ? 26 : 17, borderRadius: '50%', border: 'none', background: '#ef4444', color: '#fff', fontSize: isMobile ? 13 : 10, cursor: 'pointer', lineHeight: isMobile ? '26px' : '17px', padding: 0 }}>✕</button>
                )}
                {/* Resize: drag right to widen the box (the text size is the same on every field). */}
                {!isCheck && showGrip && (
                  <div
                    onMouseDown={e => onResizeStart(e, f)}
                    onTouchStart={e => onTouchResizeStart(e, f)}
                    title="Drag to widen this field (text size is the same on every field)"
                    aria-label="Resize field"
                    style={{ position: 'absolute', bottom: isMobile ? -13 : -9, right: isMobile ? -13 : -9,
                      width: isMobile ? 26 : 17, height: isMobile ? 26 : 17, borderRadius: '50%',
                      background: '#2563eb', color: '#fff', cursor: 'nwse-resize', touchAction: 'none',
                      display: 'flex', alignItems: 'center', justifyContent: 'center',
                      fontSize: isMobile ? 13 : 10, lineHeight: 1, userSelect: 'none', zIndex: 2 }}>⤡</div>
                )}
              </div>
            );
            })}
          </div>
          );
        })}
        </div>
      </div>

      {!isMobile && pages.length > 0 && (
        <div style={{ width: 186, flexShrink: 0, background: '#fff', borderLeft: '1px solid #eef0f2', overflowY: 'auto', padding: '16px 14px' }}>
          <div style={{ fontSize: 13, fontWeight: 800, color: '#111', lineHeight: 1.35, wordBreak: 'break-word' }}>{form.name}</div>
          <div style={{ fontSize: 12, color: '#9ca3af', margin: '2px 0 12px' }}>{pages.length} page{pages.length === 1 ? '' : 's'}</div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            {pages.map(pd => {
              const on = activePage === pd.num;
              const placedHere = fields.filter(f => f.page === pd.num).length;
              return (
                <button key={pd.num} onClick={() => goToPage(pd.num)} title={`Go to page ${pd.num}`}
                  style={{ padding: 5, borderRadius: 8, cursor: 'pointer', background: on ? '#fdf6e9' : '#fff',
                    border: on ? '2px solid #c9922c' : '1px solid #e5e7eb', textAlign: 'center', fontFamily: "'DM Sans',sans-serif" }}>
                  <div style={{ position: 'relative', width: '100%', aspectRatio: `${pd.pw}/${pd.ph}`, background: '#fff', boxShadow: '0 1px 4px rgba(0,0,0,.18)', overflow: 'hidden' }}>
                    <PageCanvas pageNum={pd.num} pdfRef={pdfRef} width={THUMB_W} />
                    {placedHere > 0 && (
                      <span style={{ position: 'absolute', top: 3, right: 3, minWidth: 15, height: 15, borderRadius: 8, background: '#c9922c', color: '#fff', fontSize: 9.5, fontWeight: 800, lineHeight: '15px', padding: '0 3px' }}>{placedHere}</span>
                    )}
                  </div>
                  <div style={{ fontSize: 11, fontWeight: on ? 800 : 600, color: on ? '#a06a12' : '#9ca3af', marginTop: 4 }}>{pd.num}</div>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* Edit history — the audit trail of who changed what on this document */}
      {showHistory && (
        <div onClick={() => setShowHistory(false)} style={{ position: 'absolute', inset: 0, background: 'rgba(15,18,20,0.4)', display: 'flex', justifyContent: 'flex-end', zIndex: 30, fontFamily: "'DM Sans',sans-serif" }}>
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

      </div>
      {emailDocId && <EmailDocDialog submissionId={emailDocId} token={authToken} onClose={() => setEmailDocId(null)} />}
    </div>
  );
}

// ── Per-page canvas ────────────────────────────────────────────────────────────
interface PdfViewport { width: number; height: number; }
interface PdfPage { getViewport: (o: { scale: number }) => PdfViewport; render: (o: { canvasContext: CanvasRenderingContext2D; viewport: PdfViewport; canvas: HTMLCanvasElement }) => { promise: Promise<void> }; }

function PageCanvas({ pageNum, pdfRef, width = RENDER_W }: { pageNum: number; pdfRef: React.RefObject<{ getPage: (n: number) => Promise<PdfPage> } | null>; width?: number }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const pdf = pdfRef.current; const canvas = ref.current;
      if (!pdf || !canvas) return;
      const page = await pdf.getPage(pageNum);
      const base = page.getViewport({ scale: 1 });
      const scale = width / base.width;
      const vp = page.getViewport({ scale });
      canvas.width = Math.floor(vp.width);
      canvas.height = Math.floor(vp.height);
      const ctx = canvas.getContext('2d');
      if (!ctx || cancelled) return;
      await page.render({ canvasContext: ctx, viewport: vp, canvas }).promise;
    })();
    return () => { cancelled = true; };
  }, [pageNum, pdfRef, width]);
  return <canvas ref={ref} style={{ display: 'block', width: '100%', height: '100%' }} />;
}
