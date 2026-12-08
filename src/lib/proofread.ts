// Spelling and grammar suggestions for an email being written. Nothing changes until the writer presses Fix.

export type Fix = { where: 'subject' | 'body'; find: string; replace: string; why: string };

/** The model's answer → fixes whose `find` really is in what was sent. Anything else is dropped. */
// Merge fields ({{first_name}}) are filled in at send time: a "fix" that changes one would break the email.
const fields = (s: string) => (s.match(/\{\{[^{}]*\}\}/g) ?? []).join('|');

export function parseFixes(raw: string, subject: string, body: string): Fix[] | null {
  const a = raw.indexOf('['), b = raw.lastIndexOf(']');
  if (a < 0 || b < a) return null;
  let list: unknown;
  try { list = JSON.parse(raw.slice(a, b + 1)); } catch { return null; }
  if (!Array.isArray(list)) return null;
  const out: Fix[] = [];
  for (const x of list as Array<Partial<Fix> | null>) {
    if (!x || typeof x.find !== 'string' || typeof x.replace !== 'string' || !x.find || x.find === x.replace) continue;
    if (fields(x.find) !== fields(x.replace) || /\{\{|\}\}/.test((x.find + x.replace).replace(/\{\{[^{}]*\}\}/g, ''))) continue;
    const where = x.where === 'subject' ? 'subject' : 'body';
    if (!(where === 'subject' ? subject : body).includes(x.find)) continue;
    out.push({ where, find: x.find, replace: x.replace, why: String(x.why ?? '').slice(0, 80) });
  }
  return out.slice(0, 40);
}

// Quoted history and a signature already in the message are not the writer's words.
const SKIP = 'blockquote, .gmail_quote, .gmail_signature, style, script';

const textNodes = (root: HTMLElement): Text[] => {
  const w = root.ownerDocument.createTreeWalker(root, 4 /* text */);
  const out: Text[] = [];
  for (let n = w.nextNode(); n; n = w.nextNode()) if (!(n.parentElement?.closest(SKIP))) out.push(n as Text);
  return out;
};

// The editor keeps some spaces as non-breaking ones; they are the same character to a reader.
const plain = (s: string) => s.replace(/ /g, ' ');

/** The writer's own text, one line per block. */
export function proofText(root: HTMLElement): string {
  let out = '', last: Element | null = null;
  for (const n of textNodes(root)) {
    const block = n.parentElement?.closest('p, div, li, h1, h2, h3, td') ?? null;
    if (out && (block !== last || n.previousSibling?.nodeName === 'BR')) out += '\n';
    out += n.data; last = block;
  }
  return plain(out).trim();
}

/** Make one fix inside the message, leaving formatting and links alone. False = the words are gone or split by formatting. */
export function applyToBody(root: HTMLElement, f: Fix): boolean {
  for (const n of textNodes(root)) {
    const i = plain(n.data).indexOf(plain(f.find));
    if (i >= 0) { n.replaceData(i, f.find.length, f.replace); return true; }
  }
  return false;
}
