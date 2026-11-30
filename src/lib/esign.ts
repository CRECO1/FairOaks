// ─────────────────────────────────────────────────────────────────────────────
// E-signature engine — server-side helpers shared by the authed envelope routes
// (/api/crm/envelopes) and the public token-gated signing route (/api/sign/[token]).
//
// Email split (see the Gmail vs Resend note): the FIRST invite is sent from the
// broker's own Gmail by the browser (session-bound), so this file only owns the
// server-to-server sends (routing to the next signer, completion) via Resend, plus
// token generation, the audit log, and all pdf-lib signature stamping.
// ─────────────────────────────────────────────────────────────────────────────
import { randomBytes, createHash } from 'crypto';
import { resolveClientIp } from '@/lib/client-ip';
import { isBrokerFilled } from '@/lib/esign-fields';
import { friendlyTitle } from '@/lib/esign-title';
import { renderEsignMessage, firstNameOf, companyFor } from '@/lib/esign-message';
import { PDFDocument, StandardFonts, rgb, PDFImage } from 'pdf-lib';
import { embedFormFonts } from '@/lib/form-fonts';
import { FORM_FONT_SIZE, FORM_INK_RGB } from '@/lib/rich-text';
import { Resend } from 'resend';
import type { SupabaseClient } from '@supabase/supabase-js';
import { chicagoDateUS } from '@/lib/chicago-time';

// The CRM (and therefore the /sign page) is served from this origin. Mirrors the
// hardcoded BASE_URL convention in action-plans/send-now + review-request.
export const APP_ORIGIN = 'https://www.fairoaksrealtygroup.com';
export const SIGN_BUCKET = 'transaction-forms';

// ── Tokens & links ───────────────────────────────────────────────────────────
export function genToken(): string {
  return randomBytes(24).toString('base64url'); // opaque, URL-safe, unguessable
}
export function signUrl(token: string): string {
  return `${APP_ORIGIN}/sign/${token}`;
}

export function esc(s: unknown): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// ── Email (server-to-server via Resend) ──────────────────────────────────────
// Branded per business unit, mirroring action-plans/send-now.
export function resendConfig(businessUnit: string): { from: string; apiKey?: string } {
  return businessUnit === 'residential'
    ? { from: 'Fair Oaks Realty Group <info@fairoaksrealtygroup.com>', apiKey: process.env.RESEND_API_KEY }
    : { from: 'CRECO <info@crecotx.com>', apiKey: process.env.RESEND_API_KEY_COMMERCIAL || process.env.RESEND_API_KEY };
}

export async function sendEsignEmail(
  businessUnit: string, to: string, subject: string, html: string,
  attachments?: Array<{ filename: string; content: string }>,
): Promise<{ ok: boolean; error?: string; id?: string }> {
  const { from, apiKey } = resendConfig(businessUnit);
  if (!apiKey) return { ok: false, error: 'RESEND API key not configured' };
  try {
    // Resend's id is what turns "sent an hour ago" into delivered / opened / bounced
    // later; it used to be discarded here.
    const { data, error } = await new Resend(apiKey).emails.send({
      from, to, subject, html,
      ...(attachments && attachments.length ? { attachments } : {}),
    });
    return error ? { ok: false, error: error.message } : { ok: true, id: data?.id };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

// Shared email shell (brand-neutral; the from-address carries the brand).
function shell(brand: string, bodyHtml: string): string {
  return `<div style="font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;max-width:560px;margin:0 auto;color:#1a1a1a">
    <div style="border-bottom:3px solid #c9922c;padding:14px 0 10px"><span style="font-size:20px;font-weight:800;letter-spacing:.5px;color:#c9922c">${esc(brand)}</span></div>
    <div style="padding:20px 2px;font-size:15px;line-height:1.55">${bodyHtml}<!--agent-signature--></div>
    <div style="border-top:1px solid #eee;margin-top:18px;padding-top:12px;font-size:11px;color:#9ca3af">
      This document is being signed electronically. If you weren’t expecting it, you can ignore this email and no action will be taken.
    </div>
  </div>`;
}
const brandName = (unit: string) => (unit === 'residential' ? 'Fair Oaks Realty Group' : 'CRECO');

export function inviteEmail(unit: string, opts: { signerName: string; docTitle: string; senderName: string; url: string; message?: string }) {
  // The note is a template (lib/esign-message) shared by every signer on the
  // envelope, so {{first_name}} is only resolvable here, per recipient. The sign-off
  // comes from the sender the caller resolved from the CRM profile, never the browser.
  const message = opts.message
    ? renderEsignMessage(opts.message, { firstName: firstNameOf(opts.signerName), documentName: friendlyTitle(opts.docTitle), senderName: opts.senderName, company: companyFor(unit) })
    : '';
  const body = `<p>Hi ${esc(opts.signerName)},</p>
    <p>${esc(opts.senderName)} has sent you <strong>${esc(friendlyTitle(opts.docTitle))}</strong> to review and sign.</p>
    ${message ? `<p style="background:#faf7ef;border-left:3px solid #c9922c;padding:10px 12px;border-radius:4px;white-space:pre-line">${esc(message)}</p>` : ''}
    <p style="margin:22px 0"><a href="${esc(opts.url)}" style="background:#c9922c;color:#fff;text-decoration:none;font-weight:700;padding:12px 22px;border-radius:8px;display:inline-block">Review &amp; Sign</a></p>
    <p style="font-size:12px;color:#6b7280">Or paste this link into your browser:<br>${esc(opts.url)}</p>`;
  return { subject: `Please sign: ${friendlyTitle(opts.docTitle)}`, html: shell(brandName(unit), body) };
}

export function routingEmail(unit: string, opts: { signerName: string; docTitle: string; url: string }) {
  const body = `<p>Hi ${esc(opts.signerName)},</p>
    <p>It’s your turn to sign <strong>${esc(friendlyTitle(opts.docTitle))}</strong>. The previous party has completed their signature.</p>
    <p style="margin:22px 0"><a href="${esc(opts.url)}" style="background:#c9922c;color:#fff;text-decoration:none;font-weight:700;padding:12px 22px;border-radius:8px;display:inline-block">Review &amp; Sign</a></p>
    <p style="font-size:12px;color:#6b7280">Or paste this link into your browser:<br>${esc(opts.url)}</p>`;
  return { subject: `Your signature is requested: ${friendlyTitle(opts.docTitle)}`, html: shell(brandName(unit), body) };
}

// Tells the sender their request is dead rather than merely slow — a declined
// envelope looks exactly like a pending one until somebody says so.
export function declinedEmail(unit: string, opts: { senderName: string; signerName: string; signerEmail: string; docTitle: string; reason?: string }) {
  const body = `<p>Hi ${esc(opts.senderName)},</p>
    <p><strong>${esc(opts.signerName)}</strong> (${esc(opts.signerEmail)}) declined to sign <strong>${esc(friendlyTitle(opts.docTitle))}</strong>.</p>
    ${opts.reason ? `<p style="background:#fef2f2;border-left:3px solid #dc2626;padding:10px 12px;border-radius:4px"><strong>Reason given:</strong><br>${esc(opts.reason)}</p>` : '<p style="color:#6b7280">No reason was given.</p>'}
    <p>The signature request has been cancelled, and no one else on it will be asked to sign. Sort out whatever is blocking it, then send a fresh request.</p>`;
  return { subject: `Declined: ${friendlyTitle(opts.docTitle)}`, html: shell(brandName(unit), body) };
}

// Chases a signer who has gone quiet. Deliberately gentler than the first invite.
export function reminderEmail(unit: string, opts: { signerName: string; docTitle: string; senderName: string; url: string; daysWaiting: number }) {
  const body = `<p>Hi ${esc(opts.signerName)},</p>
    <p>Just a reminder that <strong>${esc(friendlyTitle(opts.docTitle))}</strong> is still waiting for your signature — ${esc(opts.senderName)} sent it ${opts.daysWaiting} day${opts.daysWaiting === 1 ? '' : 's'} ago.</p>
    <p style="margin:22px 0"><a href="${esc(opts.url)}" style="background:#c9922c;color:#fff;text-decoration:none;font-weight:700;padding:12px 22px;border-radius:8px;display:inline-block">Review &amp; Sign</a></p>
    <p style="font-size:12px;color:#6b7280">Or paste this link into your browser:<br>${esc(opts.url)}</p>
    <p style="font-size:12px;color:#6b7280">If you have questions about the document, reply to this email rather than signing.</p>`;
  return { subject: `Reminder — please sign: ${friendlyTitle(opts.docTitle)}`, html: shell(brandName(unit), body) };
}

// Tells the sender a signature just landed and who has it now — so a request that is
// moving doesn't have to be checked on. Sent per signature, except the last (that one gets
// the completion email with the executed copy).
export function signedProgressEmail(unit: string, opts: { senderName: string; signerName: string; docTitle: string; nextName?: string; signed: number; total: number }) {
  const t = friendlyTitle(opts.docTitle);
  const body = `<p>Hi ${esc(opts.senderName)},</p>
    <p><strong>${esc(opts.signerName)}</strong> signed <strong>${esc(t)}</strong> (${opts.signed} of ${opts.total}).</p>
    ${opts.nextName ? `<p>It has gone to <strong>${esc(opts.nextName)}</strong> next. You’ll get the fully executed copy once everyone has signed.</p>` : ''}`;
  return { subject: `Signed by ${opts.signerName}: ${t}`, html: shell(brandName(unit), body) };
}

export function completedEmail(unit: string, opts: { recipientName: string; docTitle: string }) {
  const body = `<p>Hi ${esc(opts.recipientName)},</p>
    <p><strong>${esc(friendlyTitle(opts.docTitle))}</strong> has been signed by all parties. The fully executed copy is attached to this email for your records.</p>
    <p style="font-size:13px;color:#6b7280">A Certificate of Completion documenting each signature is included on the final page.</p>`;
  return { subject: `Completed: ${friendlyTitle(opts.docTitle)}`, html: shell(brandName(unit), body) };
}

// Every executed document is copied here as well as to the signers and the agent
// who sent it. Overridable without a deploy, but it falls back to the broker's
// address rather than silently copying no one if the variable goes missing.
export const ARCHIVE_RECIPIENTS: string[] = (process.env.ESIGN_ARCHIVE_EMAILS || 'zack@crecotx.com')
  .split(',').map(s => s.trim()).filter(Boolean);

// ── Audit log ────────────────────────────────────────────────────────────────
export async function logEvent(
  admin: SupabaseClient, envelopeId: string, signerId: string | null, event: string,
  opts?: { actor?: string; ip?: string | null; ua?: string | null; meta?: Record<string, unknown> },
): Promise<void> {
  await admin.from('crm_envelope_events').insert([{
    envelope_id: envelopeId, signer_id: signerId, event,
    actor: opts?.actor ?? 'system', ip: opts?.ip ?? null, user_agent: opts?.ua ?? null, meta: opts?.meta ?? null,
  }]);
}

export function clientIp(req: Request): string | null {
  const ip = resolveClientIp(req.headers);
  return ip === 'unknown' ? null : ip;
}

// ── PDF stamping ─────────────────────────────────────────────────────────────
// A field row from crm_form_fields (fractions x/y/w/h are page-relative; y is the
// underline/baseline fraction from the top, matching TransactionDocEditor).
export interface SignField {
  page: number; x: number; y: number; w: number; h: number;
  type: string; field_key?: string | null; signer_role?: string | null;
}

const winAnsi = (s: string): string =>
  (s || '').replace(/[‘’‚′]/g, "'").replace(/[“”„″]/g, '"').replace(/[–—−]/g, '-')
    .replace(/…/g, '...').replace(/[^\x09\x0A\x0D\x20-\xFF]/g, '');

// Stamp one signer's fields onto the PDF: signature/initial fields get the drawn
// PNG; date_signed fields get the date; name/text fields get the typed name.
// Returns the new PDF bytes. Coordinate transform mirrors TransactionDocEditor:
// x = fx*W  ·  baseline y = H - fy*H  (image sits its bottom on that baseline).
export async function stampSignerFields(
  baseBytes: Uint8Array,
  fields: SignField[],
  data: { signaturePng?: Uint8Array; typedName: string; dateStr: string },
): Promise<Uint8Array> {
  const doc = await PDFDocument.load(baseBytes, { ignoreEncryption: true });
  // Anything typed into a form (date signed, printed name) uses the same standard form text as every other fill.
  const { font } = await embedFormFonts(doc);
  const fillSize = FORM_FONT_SIZE * 0.85;
  const fillInk = rgb(...FORM_INK_RGB);
  const cursive = await doc.embedFont(StandardFonts.HelveticaOblique);
  const png = data.signaturePng ? await doc.embedPng(data.signaturePng) : null;
  const pages = doc.getPages();

  for (const f of fields) {
    const pg = pages[f.page - 1];
    if (!pg) continue;
    const { width, height } = pg.getSize();
    const x = f.x * width;
    const baseline = height - f.y * height; // the field's underline, in PDF coords

    if ((f.type === 'signature' || f.type === 'initial')) {
      const boxW = Math.max(40, f.w * width);
      if (png) {
        const scale = boxW / png.width;
        const drawH = Math.min(png.height * scale, 46); // cap height so it sits on the line
        const drawW = drawH * (png.width / png.height);
        pg.drawImage(png, { x, y: baseline, width: drawW, height: drawH });
      } else {
        // typed-signature fallback in a script-like face
        pg.drawText(winAnsi(data.typedName), { x, y: baseline + 2, size: f.type === 'initial' ? 12 : 18, font: cursive, color: rgb(0.05, 0.05, 0.35) });
      }
    } else if (f.type === 'date_signed') {
      pg.drawText(winAnsi(data.dateStr), { x, y: baseline + 2, size: fillSize, font, color: fillInk });
    } else {
      // a text field bound to this signer (e.g. printed name)
      pg.drawText(winAnsi(data.typedName), { x, y: baseline + 2, size: fillSize, font, color: fillInk });
    }
  }
  return doc.save();
}

/** "iPhone · Safari" from a user-agent string — enough to tell a signer's device apart in an audit trail without storing more than we already hold. */
export function deviceOf(ua?: string | null): string {
  if (!ua) return 'unknown device';
  const os = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android' : /Macintosh|Mac OS X/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : 'device';
  const br = /Edg\//.test(ua) ? 'Edge' : /OPR\/|Opera/.test(ua) ? 'Opera' : /Firefox\//.test(ua) ? 'Firefox' : /CriOS|Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'browser';
  return `${os} · ${br}`;
}

export interface CertSigner {
  name: string; email: string; role: string; signedAt?: string | null; ip?: string | null;
  // What each person did, so a dispute can be answered from this page alone.
  device?: string | null; consentAt?: string | null; inPerson?: boolean; style?: string | null;
  spots?: { initials: number; signatures: number; dates: number; fillIns: number };
}

// Append a Certificate of Completion page (the audit trail that makes it enforceable).
export async function appendCertificate(
  pdfBytes: Uint8Array,
  info: { docTitle: string; envelopeId: string; docSha256?: string; signers: CertSigner[] },
): Promise<Uint8Array> {
  const doc = await PDFDocument.load(pdfBytes, { ignoreEncryption: true });
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const M = 56;
  let page = doc.addPage([612, 792]);
  const head = (p: typeof page) => {
    p.drawRectangle({ x: 0, y: 792 - 42, width: 612, height: 42, color: rgb(0.788, 0.573, 0.173) });
    p.drawText('Certificate of Completion', { x: M, y: 792 - 30, size: 16, font: bold, color: rgb(1, 1, 1) });
  };
  head(page);
  let y = 792 - 74;
  // Many signers no longer run off the bottom of the page: a new certificate page picks up where this one ends.
  const room = (need: number) => { if (y - need < 60) { page = doc.addPage([612, 792]); head(page); y = 792 - 74; } };
  const line = (t: string, f = font, size = 10, color = rgb(0.1, 0.1, 0.12)) => { room(size + 6); page.drawText(winAnsi(t), { x: M, y, size, font: f, color }); y -= size + 6; };
  const grey = rgb(0.4, 0.42, 0.46);
  line(`Document: ${info.docTitle}`, bold, 11);
  line(`Envelope ID: ${info.envelopeId}`, font, 9, grey);
  if (info.docSha256) {
    // The fingerprint of the signed document (without this page): change one character in it and this no longer matches.
    line('Signed document SHA-256:', font, 8.5, grey);
    line(info.docSha256.slice(0, 32), font, 8.5, grey);
    line(info.docSha256.slice(32), font, 8.5, grey);
  }
  y -= 8;
  line('Signers', bold, 12, rgb(0.62, 0.45, 0.13));
  for (const s of info.signers) {
    room(70);
    line(`${s.name}  (${s.role})`, bold, 10.5);
    line(`   ${s.email}`, font, 9, grey);
    line(`   Signed: ${s.signedAt ? new Date(s.signedAt).toUTCString() : '—'}${s.ip ? `   ·   IP ${s.ip}` : ''}`, font, 9, grey);
    const how = [s.device, s.inPerson ? 'signed in person on the sender’s device' : null, s.consentAt ? `e-sign consent ${new Date(s.consentAt).toUTCString()}` : null].filter(Boolean).join('   ·   ');
    if (how) line(`   ${how}`, font, 8.5, grey);
    if (s.spots) {
      const bits = [s.spots.signatures && `${s.spots.signatures} signature${s.spots.signatures > 1 ? 's' : ''}`, s.spots.initials && `${s.spots.initials} initials`, s.spots.dates && `${s.spots.dates} date${s.spots.dates > 1 ? 's' : ''}`, s.spots.fillIns && `${s.spots.fillIns} fill-in${s.spots.fillIns > 1 ? 's' : ''}`].filter(Boolean);
      if (bits.length) line(`   Placed: ${bits.join(' · ')}${s.style ? `   ·   style: ${s.style}` : ''}`, font, 8.5, grey);
    }
    y -= 6;
  }
  y -= 6;
  room(60);
  page.drawLine({ start: { x: M, y }, end: { x: 612 - M, y }, thickness: 0.75, color: rgb(0.9, 0.91, 0.93) });
  y -= 16;
  line('Each party consented to sign electronically (ESIGN/UETA). This certificate records the', font, 8.5, rgb(0.5, 0.52, 0.56));
  line('identity, timestamp, device and network address captured at the time of each signature.', font, 8.5, rgb(0.5, 0.52, 0.56));
  return doc.save();
}

export interface ExecutedSigner {
  name: string; email: string; role: string;
  // 1-based position in the signing order — how a field addresses THIS person.
  index?: number;
  signedAt?: string | null; ip?: string | null;
  signaturePng?: Uint8Array | null; typedName?: string;
  // The signer's initials in the same hand as their signature. Falls back to drawn
  // block letters when a signer typed a name instead of adopting a style.
  initialsPng?: Uint8Array | null;
  // Audit detail for the certificate page.
  userAgent?: string | null; consentAt?: string | null; inPerson?: boolean; style?: string | null;
}

// A field the agent placed on the doc (from the submission). Signature/initial/date
// are stamped from the signer's adopted marks; text/check carry a `value` the signer
// entered (persisted back into the submission when they sign) and are drawn as-is.
// A field addresses a specific signer by their place in the signing order. Role alone
// can't: two clients on the same document would both resolve to the first one.
export interface PlacedField { page: number; fx: number; fy: number; fw: number; type: string; signerRole?: string | null; signerIndex?: number | null; value?: string | null; size?: number | null }

// Assemble the fully-executed PDF: stamp each signer's signature/initials/date onto
// the fields the agent PLACED (inline, on the doc's own lines); any signer without
// a placed field lands on an appended Signatures page; then the Certificate.
export async function buildExecutedPdf(
  sourceBytes: Uint8Array,
  info: { docTitle: string; envelopeId: string; signers: ExecutedSigner[]; sigFields?: PlacedField[] },
): Promise<Uint8Array> {
  return (await buildExecutedParts(sourceBytes, info)).full;
}

// Both copies of the executed document, from one pass:
//   clean — the signed document itself, nothing appended after it
//   full  — the same plus the Certificate of Completion (the audit trail)
// Agents usually want to send a counterparty the clean one; the certificate is
// what makes it enforceable, so it's what we keep and email.
export async function buildExecutedParts(
  sourceBytes: Uint8Array,
  info: { docTitle: string; envelopeId: string; signers: ExecutedSigner[]; sigFields?: PlacedField[] },
): Promise<{ clean: Uint8Array; full: Uint8Array }> {
  const doc = await PDFDocument.load(sourceBytes, { ignoreEncryption: true });
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const cursive = await doc.embedFont(StandardFonts.HelveticaOblique);
  const pages = doc.getPages();
  const initialsOf = (n: string) => (n || '').split(/\s+/).filter(Boolean).map(w => w[0]).join('').toUpperCase().slice(0, 4);

  // Embed each signer's drawn signature once.
  const png = new Map<string, PDFImage | null>();
  const inits = new Map<string, PDFImage | null>();
  for (const s of info.signers) {
    if (s.signaturePng) { try { png.set(s.email, await doc.embedPng(s.signaturePng)); } catch { png.set(s.email, null); } }
    if (s.initialsPng) { try { inits.set(s.email, await doc.embedPng(s.initialsPng)); } catch { inits.set(s.email, null); } }
  }

  // Inline stamping onto agent-placed fields. Signature/initial/date come from the
  // signer's adopted marks; text/check carry the value the signer typed (persisted
  // back into the submission when they signed).
  const placed = (info.sigFields || []).filter(f => ['signature', 'initial', 'date', 'date_signed', 'text', 'check'].includes(f.type));
  const inline = new Set<string>();
  for (const f of placed) {
    // Prefer the exact signer the agent assigned; fall back to first-of-role for
    // documents whose fields were placed before per-signer assignment existed.
    const s = (f.signerIndex ? info.signers.find(x => x.index === f.signerIndex) : null)
      ?? info.signers.find(x => (x.role || 'client') === (f.signerRole || 'client'));
    if (!s) continue;
    const pg = pages[(f.page || 1) - 1]; if (!pg) continue;
    const { width, height } = pg.getSize();
    const x = f.fx * width; const baseline = height - f.fy * height;
    if (f.type === 'signature') {
      const img = png.get(s.email);
      if (img) { const w = Math.max(40, f.fw * width); const h = Math.min(w / (img.width / img.height), 38); pg.drawImage(img, { x, y: baseline, width: h * (img.width / img.height), height: h }); }
      else pg.drawText(winAnsi(s.typedName || s.name), { x, y: baseline + 2, size: 15, font: cursive, color: rgb(0.05, 0.05, 0.35) });
      inline.add(s.email);
    } else if (f.type === 'initial') {
      const ini = inits.get(s.email);
      if (ini) { const w = Math.max(20, f.fw * width); const h = Math.min(w / (ini.width / ini.height), 26); pg.drawImage(ini, { x, y: baseline, width: h * (ini.width / ini.height), height: h }); }
      else pg.drawText(winAnsi(initialsOf(s.typedName || s.name)), { x, y: baseline + 2, size: 12, font: cursive, color: rgb(0.05, 0.05, 0.35) });
      inline.add(s.email);
    } else if (f.type === 'text') {
      // The signer's typed answer, at the size the agent scaled the box to, wrapped to
      // the box width.
      const val = winAnsi(String(f.value ?? '').trim());
      const sz = Math.max(7, Math.min(Number(f.size) || 10, 20));
      if (val) pg.drawText(val, { x, y: baseline + 2, size: sz, font, color: rgb(0.06, 0.06, 0.1), maxWidth: Math.max(24, f.fw * width), lineHeight: sz + 2 });
    } else if (f.type === 'check') {
      // Centred in the box, matching how the document editor stamps a ticked box.
      if (String(f.value ?? '').trim()) {
        const box = f.fw * width; const sz = 12; const xw = bold.widthOfTextAtSize('X', sz);
        pg.drawText('X', { x: x + Math.max(0, (box - xw) / 2), y: baseline + Math.max(1, (box - sz * 0.72) / 2), size: sz, font: bold, color: rgb(0.06, 0.06, 0.1) });
      }
    } else {
      pg.drawText(winAnsi(s.signedAt ? chicagoDateUS(new Date(s.signedAt)) : ''), { x, y: baseline + 2, size: 10, font, color: rgb(0.06, 0.06, 0.1) });
      inline.add(s.email);
    }
  }

  // Fallback Signatures page for any signer with no placed field.
  const pageSigners = info.signers.filter(s => !inline.has(s.email));
  if (pageSigners.length) {
    let page = doc.addPage([612, 792]);
    const M = 56; let y = 792 - 74;
    page.drawRectangle({ x: 0, y: 792 - 46, width: 612, height: 46, color: rgb(0.788, 0.573, 0.173) });
    page.drawText('Signatures', { x: M, y: 792 - 31, size: 18, font: bold, color: rgb(1, 1, 1) });
    page.drawText(winAnsi(info.docTitle), { x: M, y, size: 11, font, color: rgb(0.3, 0.3, 0.34) });
    y -= 34;
    for (const s of pageSigners) {
      if (y < 150) { page = doc.addPage([612, 792]); y = 792 - 74; }
      page.drawText(winAnsi(s.role.toUpperCase()), { x: M, y, size: 8.5, font: bold, color: rgb(0.62, 0.45, 0.13) }); y -= 8;
      const img = png.get(s.email);
      if (img) { const w = Math.min(210, img.width * 0.5); const h = Math.min(w * (img.height / img.width), 54); page.drawImage(img, { x: M, y: y - h + 6, width: w, height: h }); y -= h; }
      else { page.drawText(winAnsi(s.typedName || s.name), { x: M, y: y - 20, size: 18, font: cursive, color: rgb(0.05, 0.05, 0.35) }); y -= 26; }
      page.drawLine({ start: { x: M, y }, end: { x: M + 270, y }, thickness: 0.7, color: rgb(0.5, 0.5, 0.55) }); y -= 13;
      page.drawText(winAnsi(`${s.name}   ·   ${s.email}`), { x: M, y, size: 9.5, font, color: rgb(0.2, 0.2, 0.24) }); y -= 12;
      page.drawText(winAnsi(`Signed electronically${s.signedAt ? '  ·  ' + new Date(s.signedAt).toUTCString() : ''}${s.ip ? '  ·  IP ' + s.ip : ''}`), { x: M, y, size: 8, font, color: rgb(0.5, 0.52, 0.56) }); y -= 30;
    }
  }

  const withSigs = await doc.save();
  // The fingerprint is of the signed document itself (no certificate page), which is the copy people actually keep.
  const docSha256 = createHash('sha256').update(withSigs).digest('hex');
  const spotsOf = (s: ExecutedSigner) => {
    const mine = placed.filter(f => (f.signerIndex ? f.signerIndex === s.index : (f.signerRole || 'client') === (s.role || 'client')));
    const n = (t: string[]) => mine.filter(f => t.includes(f.type)).length;
    return { initials: n(['initial']), signatures: n(['signature']), dates: n(['date', 'date_signed']), fillIns: n(['text', 'check']) };
  };
  const certSigners: CertSigner[] = info.signers.map(s => ({
    name: s.name, email: s.email, role: s.role, signedAt: s.signedAt, ip: s.ip,
    device: s.userAgent ? deviceOf(s.userAgent) : null, consentAt: s.consentAt, inPerson: s.inPerson, style: s.style, spots: spotsOf(s),
  }));
  return { clean: withSigs, full: await appendCertificate(withSigs, { docTitle: info.docTitle, envelopeId: info.envelopeId, signers: certSigners, docSha256 }) };
}

// ── Finalize ─────────────────────────────────────────────────────────────────
// Assemble + store the executed PDF for a fully-signed envelope, mark it completed,
// and email the executed copy to every signer + the broker. Self-contained and
// idempotent-safe (upsert on a stable path), so it backs BOTH the last signer's
// sign callback AND an authed retry for a request that got stuck mid-finalize.
export interface FinalizeSigner {
  name: string; email: string; signer_role: string;
  signed_at: string | null; ip: string | null; signature_path: string | null; typed_name: string | null;
  initials_path?: string | null;
  user_agent?: string | null; consent_at?: string | null; in_person?: boolean | null; signature_style?: string | null;
}
/**
 * File an executed onboarding document against the agent's recruiting contact.
 *
 * Envelopes carry a deal, not a contact, and recruiting deliberately does not
 * use deals — an agent being hired is not a transaction. The link that does
 * exist is the signer's email address, which is the same address the applicant
 * used, so the executed copy is filed by matching it.
 *
 * Scoped to contacts tagged `Recruiting`, so a client who signs a lease is
 * never touched by this. Best-effort in every sense: the envelope is already
 * completed and stored before this runs, and any failure is logged and
 * swallowed rather than failing the signing.
 */
async function fileToRecruitingContact(
  admin: SupabaseClient,
  env: { id: string; title: string },
  signers: FinalizeSigner[],
  executedPath: string,
): Promise<void> {
  try {
    const emails = signers.map(s => (s.email || '').toLowerCase().trim()).filter(Boolean);
    if (!emails.length) return;

    const { data: contacts } = await admin
      .from('crm_clients')
      .select('id, agent_id, first_name, last_name, tags')
      .in('email', emails)
      .contains('tags', ['Recruiting']);
    if (!contacts?.length) return;

    for (const c of contacts) {
      await admin.from('crm_activity').insert([{
        client_id: c.id,
        agent_id: c.agent_id,
        type: 'email',
        notes:
          `Signed: ${env.title}. Executed copy stored at ${executedPath} ` +
          `(envelope ${env.id}). Filed automatically on completion.`,
      }]);
      await admin.from('crm_clients').update({ last_touched_at: new Date().toISOString() }).eq('id', c.id);
    }
  } catch (err) {
    console.error('[esign] could not file executed doc to a recruiting contact:', err);
  }
}

/**
 * File the signed (clean) copy in the deal's own Documents folder, so it is where everyone already looks for the deal's paperwork instead of
 * only on the E-Sign page. Idempotent — one fixed object name per envelope, so a retried finalize adds nothing — and best-effort: the envelope
 * is already complete, so any failure here is logged and swallowed.
 */
async function fileToDeal(admin: SupabaseClient, env: { id: string; title: string; deal_id?: string | null; created_by: string | null }, clean: Uint8Array): Promise<void> {
  try {
    if (!env.deal_id) return;
    const storagePath = `${env.deal_id}/signed-${env.id}.pdf`;
    const { data: have } = await admin.from('crm_deal_docs').select('id').eq('storage_path', storagePath).maybeSingle();
    if (have) return;
    const { error: upErr } = await admin.storage.from('deal-docs').upload(storagePath, Buffer.from(clean), { contentType: 'application/pdf', upsert: true });
    if (upErr) { console.error('[esign] could not file the signed copy to the deal', upErr.message); return; }
    const name = `${(env.title || 'Document').replace(/\.pdf$/i, '').slice(0, 120)} — signed.pdf`;
    const { error: rowErr } = await admin.from('crm_deal_docs').insert([{ deal_id: env.deal_id, name, storage_path: storagePath, file_size: clean.byteLength, file_type: 'application/pdf', uploaded_by: env.created_by }]);
    if (rowErr) { console.error('[esign] signed copy stored but not listed on the deal', rowErr.message); await admin.storage.from('deal-docs').remove([storagePath]); }
  } catch (e) { console.error('[esign] fileToDeal', e); }
}

export async function finalizeEnvelope(
  admin: SupabaseClient,
  env: { id: string; title: string; business_unit: string; source_path: string | null; submission_id: string | null; created_by: string | null; deal_id?: string | null },
  signers: FinalizeSigner[],
): Promise<{ ok: boolean; error?: string }> {
  try {
    if (!env.source_path) return { ok: false, error: 'This request has no source document to execute.' };
    const { data: srcBlob } = await admin.storage.from(SIGN_BUCKET).download(env.source_path);
    if (!srcBlob) return { ok: false, error: 'The source document could not be downloaded.' };
    const srcBytes = new Uint8Array(await srcBlob.arrayBuffer());

    const execSigners: ExecutedSigner[] = [];
    for (const s of signers) {
      const grab = async (path?: string | null): Promise<Uint8Array | null> => {
        if (!path) return null;
        const { data: pb } = await admin.storage.from(SIGN_BUCKET).download(path);
        return pb ? new Uint8Array(await pb.arrayBuffer()) : null;
      };
      const png = await grab(s.signature_path);
      const ini = await grab(s.initials_path);
      execSigners.push({ name: s.name, email: s.email, role: s.signer_role, index: execSigners.length + 1, signedAt: s.signed_at, ip: s.ip, signaturePng: png, initialsPng: ini, typedName: s.typed_name || undefined,
        userAgent: s.user_agent ?? null, consentAt: s.consent_at ?? null, inPerson: !!s.in_person, style: s.signature_style ?? null });
    }

    let sigFields: PlacedField[] = [];
    if (env.submission_id) {
      const { data: sub } = await admin.from('crm_form_submissions').select('values').eq('id', env.submission_id).maybeSingle();
      const vals: Array<{ page?: number; fx: number; fy: number; fw: number; type?: string; signerRole?: string; signerIndex?: number; value?: string; size?: number }> = Array.isArray(sub?.values) ? sub!.values : [];
      sigFields = vals
        // Broker-filled blanks are already in the source PDF; stamping them again doubled them.
        .filter(f => ['signature', 'initial', 'date', 'date_signed', 'text', 'check'].includes(String(f.type)) && !isBrokerFilled(f))
        .map(f => ({ page: f.page ?? 1, fx: f.fx, fy: f.fy, fw: f.fw, type: String(f.type), signerRole: f.signerRole ?? 'client', signerIndex: f.signerIndex ?? null, value: f.value ?? null, size: f.size ?? null }));
    }

    const { clean, full: executed } = await buildExecutedParts(srcBytes, { docTitle: env.title, envelopeId: env.id, signers: execSigners, sigFields });
    const execPath = `executed/${env.id}.pdf`;
    const cleanPath = `executed/${env.id}-signed.pdf`;
    const { error: upErr } = await admin.storage.from(SIGN_BUCKET).upload(execPath, Buffer.from(executed), { contentType: 'application/pdf', upsert: true });
    if (upErr) return { ok: false, error: upErr.message };
    // Best-effort: the certificate copy is the record of truth, so a failure here
    // must not fail completion — it only means no clean download.
    const { error: cleanErr } = await admin.storage.from(SIGN_BUCKET).upload(cleanPath, Buffer.from(clean), { contentType: 'application/pdf', upsert: true });
    if (cleanErr) console.error('[esign] clean copy upload failed', cleanErr);

    const nowIso = new Date().toISOString();
    await admin.from('crm_envelopes').update({ status: 'completed', executed_path: execPath, executed_clean_path: cleanErr ? null : cleanPath, completed_at: nowIso, updated_at: nowIso }).eq('id', env.id);
    await logEvent(admin, env.id, null, 'completed', { actor: 'system' });
    // A document whose title starts with "TEST" is a trial run: once it completes it files itself away (archived — never deleted, a signed
    // record is kept) so it doesn't clutter the Signed list. Everything else about completion is unchanged.
    if (/^\s*test[\s_-]/i.test(env.title || '')) await admin.from('crm_envelopes').update({ archived_at: nowIso }).eq('id', env.id);
    await fileToRecruitingContact(admin, env, signers, cleanErr ? execPath : cleanPath);
    await fileToDeal(admin, env, clean);

    // Email the executed copy to every signer + the broker (best-effort; the doc is
    // already stored + marked completed, so a mail failure never blocks completion).
    const b64 = Buffer.from(executed).toString('base64');
    const attach = [{ filename: `${(env.title || 'document').replace(/[^a-z0-9]+/gi, '-').slice(0, 40)}-signed.pdf`, content: b64 }];
    const recipients = new Map<string, string>();
    for (const s of signers) if (s.email) recipients.set(s.email.toLowerCase(), s.name);
    if (env.created_by) {
      const { data: prof } = await admin.from('crm_profiles').select('email, first_name, last_name').eq('id', env.created_by).maybeSingle();
      if (prof?.email) recipients.set(String(prof.email).toLowerCase(), `${prof.first_name ?? ''} ${prof.last_name ?? ''}`.trim() || 'Broker');
    }
    // The broker keeps a copy of everything that executes, whoever sent it —
    // without this an agent's completed lease only reaches that agent. Deduped
    // by the map, so sending your own document does not arrive twice.
    for (const addr of ARCHIVE_RECIPIENTS) recipients.set(addr.toLowerCase(), 'Zachary');
    for (const [email, name] of recipients) {
      const { subject, html } = completedEmail(env.business_unit, { recipientName: name, docTitle: env.title });
      await sendEsignEmail(env.business_unit, email, subject, html, attach);
    }
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}
