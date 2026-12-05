// Can this domain receive email at all? A free check against the internet's own address book (DNS): nothing is sent to
// the address and no outside company sees it. It answers one question only, "does a mail server exist for this domain",
// not "does this mailbox exist".
//
// It is deliberately cautious, because a wrong "dead" would hold back a good address:
//   dead    = the domain does not exist, or it exists and publishes no mail server and no address at all
//   unknown = anything else that is not a clear yes (a timeout, a server error) — treated as fine by every caller
// and before any "dead" is believed, a known-good domain must resolve in the same batch (so a broken resolver on our
// side turns every answer into "unknown" instead of condemning a whole list).
import { promises as nodeDns } from 'node:dns';

export type DomainVerdict = 'ok' | 'dead' | 'unknown';

export interface Resolver {
  resolveMx(domain: string): Promise<{ exchange: string; priority: number }[]>;
  resolve4(domain: string): Promise<string[]>;
  resolve6(domain: string): Promise<string[]>;
}

// The two answers that mean "there is nothing here": the name does not exist, or it has no record of that kind.
const NOTHING = new Set(['ENOTFOUND', 'ENODATA']);
const CONTROL_DOMAIN = 'gmail.com';

export const domainOfEmail = (email: string | null | undefined): string => {
  const d = String(email ?? '').trim().toLowerCase().split('@')[1] ?? '';
  return d.replace(/\.$/, '');
};

const looksLikeDomain = (d: string) => /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(d);

type Lookup<T> = { ok: true; value: T } | { ok: false; nothing: boolean };
async function ask<T>(p: Promise<T>): Promise<Lookup<T>> {
  try { return { ok: true, value: await p }; }
  catch (e) { return { ok: false, nothing: NOTHING.has(String((e as { code?: unknown })?.code ?? '')) }; }
}

/** One domain, no time limit of its own (see checkDomains for the limit and the control). */
export async function domainVerdict(domain: string, r: Resolver = nodeDns): Promise<DomainVerdict> {
  const d = domain.trim().toLowerCase().replace(/\.$/, '');
  if (!looksLikeDomain(d)) return 'unknown';   // a malformed address is the format check's business, not this one's
  const mx = await ask(r.resolveMx(d));
  if (mx.ok) {
    const real = mx.value.filter(m => m.exchange && m.exchange !== '.');
    if (real.length) return 'ok';
    if (mx.value.length) return 'dead';         // a "null MX": the domain says in so many words that it takes no mail
  } else if (!mx.nothing) return 'unknown';
  // No mail server published. Mail may still be delivered to the domain's own address, so look for one.
  const [a, aaaa] = await Promise.all([ask(r.resolve4(d)), ask(r.resolve6(d))]);
  if ((a.ok && a.value.length) || (aaaa.ok && aaaa.value.length)) return 'ok';
  const none = (l: Lookup<string[]>) => (l.ok ? l.value.length === 0 : l.nothing);
  return none(a) && none(aaaa) ? 'dead' : 'unknown';
}

const withTimeout = <T,>(p: Promise<T>, ms: number, fallback: T): Promise<T> =>
  new Promise<T>(resolve => {
    const t = setTimeout(() => resolve(fallback), ms);
    p.then(v => { clearTimeout(t); resolve(v); }, () => { clearTimeout(t); resolve(fallback); });
  });

export interface CheckOptions {
  resolver?: Resolver;
  /** Domains known to be fine (the big free-mail providers): never looked up. */
  skip?: Set<string>;
  /** Longest wait for one domain. */
  perDomainMs?: number;
  /** Longest wait for the whole batch; anything not answered by then is "unknown". */
  budgetMs?: number;
  concurrency?: number;
}

/**
 * Check many domains at once. Returns a verdict for every distinct domain asked about. If the control domain does not
 * come back "ok", no "dead" is believed and every answer is "unknown".
 */
export async function checkDomains(domains: string[], opts: CheckOptions = {}): Promise<Map<string, DomainVerdict>> {
  const r = opts.resolver ?? nodeDns;
  const perDomainMs = opts.perDomainMs ?? 3000;
  const deadline = Date.now() + (opts.budgetMs ?? 12_000);
  const out = new Map<string, DomainVerdict>();
  const todo: string[] = [];
  for (const raw of domains) {
    const d = String(raw ?? '').trim().toLowerCase().replace(/\.$/, '');
    if (!d || out.has(d)) continue;
    if (opts.skip?.has(d)) { out.set(d, 'ok'); continue; }
    out.set(d, 'unknown');
    todo.push(d);
  }
  if (!todo.length) return out;

  const control = await withTimeout(domainVerdict(CONTROL_DOMAIN, r), perDomainMs, 'unknown' as DomainVerdict);
  if (control !== 'ok') return out;             // our own lookups are not working: say nothing about anyone

  let next = 0;
  const worker = async () => {
    while (next < todo.length) {
      const d = todo[next++];
      const left = deadline - Date.now();
      if (left <= 0) return;
      out.set(d, await withTimeout(domainVerdict(d, r), Math.min(perDomainMs, left), 'unknown' as DomainVerdict));
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(opts.concurrency ?? 10, todo.length)) }, worker));
  return out;
}

/** The domains in a list of addresses that cannot receive mail. Empty when the check could not run. */
export async function deadDomainsOf(emails: (string | null | undefined)[], opts: CheckOptions = {}): Promise<Set<string>> {
  const verdicts = await checkDomains(emails.map(domainOfEmail).filter(Boolean), opts);
  return new Set([...verdicts].filter(([, v]) => v === 'dead').map(([d]) => d));
}
