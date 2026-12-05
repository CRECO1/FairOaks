// Catches the email mistakes that otherwise only show up as a bounce days later: not an address at all, a placeholder, or a
// near-miss of a common mail provider ("gmial.com", ".con"). `emailProblem` blocks; `emailWarning` only asks.

const FORMAT = /^[^\s@,;<>()]+@[^\s@,;<>()]+\.[A-Za-z]{2,}$/;

/** Not usable as an address at all. null when it looks like one. */
export function emailProblem(raw: string): string | null {
  const e = raw.trim();
  if (!e) return null;
  if (/[,;\s]/.test(e)) return 'One address only — no spaces, commas or semicolons';
  if (!FORMAT.test(e)) return 'That doesn’t look like an email address';
  return null;
}

const TYPOS: Record<string, string> = {
  'gmial.com': 'gmail.com', 'gmai.com': 'gmail.com', 'gmail.co': 'gmail.com', 'gmail.con': 'gmail.com', 'gnail.com': 'gmail.com', 'gmaill.com': 'gmail.com', 'gamil.com': 'gmail.com',
  'yaho.com': 'yahoo.com', 'yahooo.com': 'yahoo.com', 'yahoo.con': 'yahoo.com', 'yhoo.com': 'yahoo.com',
  'hotmial.com': 'hotmail.com', 'hotmai.com': 'hotmail.com', 'hotmail.con': 'hotmail.com',
  'outlok.com': 'outlook.com', 'outlook.con': 'outlook.com', 'iclod.com': 'icloud.com', 'icloud.con': 'icloud.com',
};

export type EmailOddity =
  | { kind: 'placeholder-domain' | 'placeholder-name' | 'no-reply' }
  | { kind: 'typo'; suggestion: string }
  | { kind: 'ending'; ending: string };

/** What looks off about a well-formed address, with no wording attached (e-sign and contacts each say it their own way). */
export function emailOddity(raw: string): EmailOddity | null {
  const e = raw.trim().toLowerCase();
  if (!e || emailProblem(e)) return null;
  const [local, domain] = e.split('@');
  if (/\.(invalid|test|example|localhost)$/.test(domain) || /^(example\.(com|org|net))$/.test(domain)) return { kind: 'placeholder-domain' };
  if (/^(test|testing|asdf|none|noemail|no-email|na|n-a|unknown|tbd)$/.test(local)) return { kind: 'placeholder-name' };
  if (/^(no-?reply|do-?not-?reply|donotreply)$/.test(local)) return { kind: 'no-reply' };
  if (TYPOS[domain]) return { kind: 'typo', suggestion: `${local}@${TYPOS[domain]}` };
  if (domain.endsWith('.con') || domain.endsWith('.cmo') || domain.endsWith('.vom')) return { kind: 'ending', ending: domain.split('.').pop()! };
  return null;
}

/** Valid-looking but probably not meant to go out. null when nothing looks off. */
export function emailWarning(raw: string): string | null {
  const o = emailOddity(raw);
  if (!o) return null;
  if (o.kind === 'typo') return `Did you mean ${o.suggestion}?`;
  if (o.kind === 'ending') return `The ending “.${o.ending}” looks like a typo for “.com”`;
  if (o.kind === 'placeholder-domain') return 'This looks like a placeholder address — a real signer would never receive it';
  if (o.kind === 'placeholder-name') return 'This looks like a placeholder name before the @';
  return 'A no-reply address can’t sign anything';
}
