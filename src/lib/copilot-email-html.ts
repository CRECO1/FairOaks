/**
 * What the Copilot writes → the HTML of the email.
 *
 * The model writes an email the way a person types one: plain text, blank lines between paragraphs, "- " for bullets,
 * sometimes **bold** or a [link](https://…). Mail is sent as text/html, where a newline is just a space, so without
 * this every Copilot email arrived as one run-on paragraph (found 2026-12-17: all seven it had ever sent did).
 *
 * The output is the markup the compose window itself produces — a <div> per line, <div><br></div> for a blank line,
 * <ul>/<ol> for lists — so a Copilot draft opens, edits and sends like one typed by hand.
 */
import { stripActiveContent } from '@/lib/strip-active-content';

const BLOCK_TAG = /<(p|br|div|ul|ol|li|table|h[1-6]|blockquote)\b[^>]*>/i;
const INLINE_TAG = /<\/?(b|strong|i|em|u|a|span)\b[^>]*>/i;

const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function link(url: string, text: string): string {
  return `<a href="${url.replace(/"/g, '%22')}" target="_blank">${text}</a>`;
}

/** Bold and links inside one already-escaped line. */
function inline(line: string): string {
  // Links are lifted out first and put back last, so nothing below rewrites the inside of an address.
  const kept: string[] = [];
  const keep = (html: string) => `\u0002${kept.push(html) - 1}\u0002`;
  let t = line.replace(/<a\b[^>]*>[\s\S]*?<\/a>/gi, m => keep(m));
  t = t.replace(/\[([^\]\n]+)\]\(((?:https?:\/\/|mailto:)[^\s)]+)\)/g, (_m, text: string, url: string) => keep(link(url, text)));
  t = t.replace(/https?:\/\/[^\s<>\u0002]+/g, raw => {
    const url = raw.replace(/(?:&quot;|&gt;|&lt;|[.,;:!?)\]'])+$/, '');
    return keep(link(url, url)) + raw.slice(url.length);
  });
  t = t.replace(/\*\*(?=\S)([^*\n]*[^*\s])\*\*/g, '<b>$1</b>');
  return t.replace(/\u0002(\d+)\u0002/g, (_m, i: string) => kept[Number(i)]);
}

export function emailBodyHtml(raw: unknown): string {
  const src = String(raw ?? '').replace(/\r\n?/g, '\n').trim();
  if (!src) return '';
  // Already laid out as HTML: keep it, minus anything active.
  if (BLOCK_TAG.test(src)) return stripActiveContent(src);
  const text = INLINE_TAG.test(src) ? stripActiveContent(src) : escapeHtml(src);

  const out: string[] = [];
  let list: { tag: 'ul' | 'ol'; items: string[] } | null = null;
  const closeList = () => {
    if (!list) return;
    out.push(`<${list.tag}>${list.items.map(i => `<li>${i}</li>`).join('')}</${list.tag}>`);
    list = null;
  };
  let blank = false;
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trimEnd();
    if (!line.trim()) { blank = true; continue; }
    const bullet = /^\s*[-*•]\s+(.*)$/.exec(line);
    // "1." only starts a numbered list at 1 or inside one: "2026. A good year" stays a sentence.
    const numbered = /^\s*(\d{1,2})[.)]\s+(.*)$/.exec(line);
    const num: string | null = numbered && (numbered[1] === '1' || (list as { tag: string } | null)?.tag === 'ol') ? numbered[2] : null;
    const item: { tag: 'ul' | 'ol'; text: string } | null = bullet ? { tag: 'ul' as const, text: bullet[1] } : num !== null ? { tag: 'ol' as const, text: num } : null;
    if (item) {
      if (list && list.tag !== item.tag) closeList();
      if (!list) {
        if (blank && out.length) out.push('<div><br></div>');
        list = { tag: item.tag, items: [] };
      }
      list.items.push(inline(item.text));
    } else {
      closeList();
      if (blank && out.length) out.push('<div><br></div>');
      out.push(`<div>${inline(line.trim())}</div>`);
    }
    blank = false;
  }
  closeList();
  return out.join('');
}
