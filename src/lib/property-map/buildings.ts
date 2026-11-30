/**
 * Property map: turns Property DB rows into BUILDINGS, and matches outside records (Texas sales-tax
 * outlets, CRM contacts) to a building by street address. Pure functions, no React, no network.
 */

export interface Street {
  /** House number, e.g. "1369". */
  num: string;
  /** Street name without direction or type, e.g. "MAIN" for "S Main Street", "IH10" for "I-10 W". */
  core: string;
  /** "N", "S", "E", "W" (or '') — only used to reject a clear north/south or east/west mismatch. */
  dir: string;
}

const DIRS: Record<string, string> = {
  N: 'N', S: 'S', E: 'E', W: 'W', NORTH: 'N', SOUTH: 'S', EAST: 'E', WEST: 'W',
  NE: 'NE', NW: 'NW', SE: 'SE', SW: 'SW',
};
// Words that END a street name. Whatever follows them is a suite, a town or noise.
const TYPES = new Set([
  'ST', 'STREET', 'RD', 'ROAD', 'DR', 'DRIVE', 'AVE', 'AV', 'AVENUE', 'BLVD', 'BOULEVARD', 'LN', 'LANE', 'WAY', 'CT', 'COURT',
  'CIR', 'CIRCLE', 'PKWY', 'PKY', 'PARKWAY', 'PL', 'PLACE', 'TRL', 'TRAIL', 'HWY', 'HIGHWAY', 'FWY', 'FREEWAY', 'LOOP', 'EXPY', 'PASS', 'RUN', 'SQ', 'PLZ', 'PLAZA', 'BEND', 'XING',
]);
const UNIT_WORDS = new Set(['STE', 'SUITE', 'UNIT', 'BLDG', 'BUILDING', 'APT', 'NO', 'SPACE', 'SPC', 'RM', 'FL', 'FLOOR']);

/** Highways are written a dozen ways ("I-10", "IH 10", "Interstate 10", "FM 3351"): fold them to one token. */
function foldHighways(s: string): string {
  return s
    .replace(/\b(?:INTERSTATE(?: HIGHWAY)?|I\.?H\.?|I)[\s-]*(10|35|37|410|20|30|45)\b/g, ' IH$1 ')
    .replace(/\b(?:FARM[\s-]TO[\s-]MARKET(?: ROAD)?|F\.?M\.?)[\s-]*(\d+)\b/g, ' FM$1 ')
    .replace(/\b(?:STATE (?:HIGHWAY|HWY)|S\.?H\.?|TX|HWY|HIGHWAY|US(?: HIGHWAY| HWY)?)[\s-]*(\d+)\b/g, ' HWY$1 ')
    .replace(/\bLOOP[\s-]*(\d+)\b/g, ' LOOP$1 ')
    // San Antonio's loops are written "Loop 410", "IH 410", "Interstate 410 Loop": one road.
    .replace(/\b(?:IH|LOOP|HWY)(410|1604)\b(?:\s+LOOP\b)?/g, 'LOOP$1');
}

export function parseStreet(address?: string | null): Street | null {
  if (!address) return null;
  const first = address.toUpperCase().split(',')[0];
  const m = first.match(/^\s*(\d{1,6})[A-Z]?\s+(.+)$/);
  if (!m) return null;
  const tokens = foldHighways(` ${m[2]} `).replace(/#.*$/, '').replace(/[.']/g, '').split(/[^A-Z0-9]+/).filter(Boolean);
  let dir = '';
  const name: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (UNIT_WORDS.has(t)) break;
    if (/^(IH|FM|HWY|LOOP)\d+$/.test(t)) { name.length = 0; name.push(t); dir = dir || DIRS[tokens[i + 1]] || ''; break; }
    // A leading direction is a direction, unless it is the whole name ("100 North St").
    if (!name.length && DIRS[t] && tokens[i + 1] && !TYPES.has(tokens[i + 1])) { dir = DIRS[t]; continue; }
    if (name.length && TYPES.has(t)) { dir = dir || DIRS[tokens[i + 1]] || ''; break; }
    name.push(t);
  }
  const core = name.join(' ');
  return core ? { num: m[1], core, dir } : null;
}

/** Same building? Same house number and street name; directions must not contradict each other. */
export function sameStreet(a: Street | null, b: Street | null): boolean {
  if (!a || !b) return false;
  if (a.num !== b.num || a.core !== b.core) return false;
  return !a.dir || !b.dir || a.dir === b.dir;
}

/** "1369 S MAIN ST STE 104" -> "104". */
export function suiteOfAddress(address?: string | null): string {
  if (!address) return '';
  const m = address.toUpperCase().match(/(?:\b(?:STE|SUITE|UNIT|BLDG|SPACE|SPC)\b\.?\s*|#\s*)([A-Z0-9-]+)\s*$/);
  return m ? m[1] : '';
}

export interface MappableProperty {
  id: string;
  name?: string; address?: string; city?: string; zip?: string;
  latitude?: number | null; longitude?: number | null;
  [k: string]: unknown;
}

export interface Building<P extends MappableProperty = MappableProperty> {
  /** Stable id: street + town when the address is usable, else the pin position. */
  key: string;
  title: string;
  cityLine: string;
  lat: number;
  lng: number;
  records: P[];
}

const hasPin = (p: MappableProperty) => Number.isFinite(p.latitude as number) && Number.isFinite(p.longitude as number);

export function buildingKey(p: MappableProperty): string {
  const s = parseStreet(p.address);
  const town = (p.zip || p.city || '').toString().trim().toUpperCase().slice(0, 40);
  if (s && town) return `${s.num} ${s.dir} ${s.core}|${town}`;
  return hasPin(p) ? `pin|${(p.latitude as number).toFixed(5)},${(p.longitude as number).toFixed(5)}` : `id|${p.id}`;
}

/** Group the rows that have a pin into buildings. Rows without one are returned separately by the caller. */
export function toBuildings<P extends MappableProperty>(properties: P[]): Building<P>[] {
  const map = new Map<string, Building<P>>();
  for (const p of properties) {
    if (!hasPin(p)) continue;
    const key = buildingKey(p);
    const found = map.get(key);
    if (found) { found.records.push(p); continue; }
    map.set(key, {
      key,
      title: (p.address || p.name || 'Unnamed property').toString(),
      cityLine: [p.city, p.zip].filter(Boolean).join(' '),
      lat: p.latitude as number,
      lng: p.longitude as number,
      records: [p],
    });
  }
  return [...map.values()];
}

const FILLER = new Set(['THE', 'A', 'OF', 'AND', 'LLC', 'INC', 'LP', 'LTD', 'PLLC', 'PC', 'CO', 'CORP', 'COMPANY', 'GROUP']);
// First words too common to identify a business on their own.
const GENERIC = new Set(['SAN', 'TEXAS', 'AMERICAN', 'NATIONAL', 'UNITED', 'FIRST', 'SOUTH', 'NORTH', 'ALAMO', 'LONE', 'HILL', 'NEW']);
const words = (name: string) => name.toUpperCase().replace(/['.]/g, '').split(/[^A-Z0-9]+/).filter(w => w && !FILLER.has(w));

/**
 * Is a CRM contact the same business as a state record at this building? The two are rarely spelled alike
 * ("Buildingstars Commercial Cleaning Solutions" vs "BUILDINGSTARS OPERATIONS, INC."). Same full name always
 * counts; otherwise the same distinctive first word in the same suite.
 */
export function sameBusiness(a: { name: string; suite: string }, b: { name: string; suite: string }): boolean {
  const x = words(a.name), y = words(b.name);
  if (!x.length || !y.length) return false;
  if (x.join('') === y.join('')) return true;
  return !!a.suite && a.suite === b.suite && x[0] === y[0] && x[0].length >= 5 && !GENERIC.has(x[0]);
}

export interface Person { id: string; name: string; person: string; type: string; phone: string; suite: string }
export interface Company { name: string; suite: string; people: Person[] }

/**
 * CRM contacts at one building, one entry per company and suite. Someone with no suite on file joins their
 * company's suite when there is only one to join.
 */
export function groupByCompany(list: Person[]): Company[] {
  // "Stream Realty Partners - Michael T. Kent, SIOR" is Stream Realty Partners: drop a tail that is the person.
  const contacts = list.map(c => {
    const m = c.name.match(/^(.+?)\s+[-–|]\s+(.+)$/);
    const last = words(c.person.split(',')[0]).pop();
    return m && last && words(m[2]).includes(last) ? { ...c, name: m[1] } : c;
  });
  const byName = new Map<string, Person[]>();
  for (const c of contacts) {
    const key = words(c.name).join('') || c.id;
    byName.set(key, [...(byName.get(key) ?? []), c]);
  }
  const out: Company[] = [];
  for (const people of byName.values()) {
    const suites = [...new Set(people.map(p => p.suite).filter(Boolean))];
    for (const suite of suites.length > 1 ? [...suites, ''] : [suites[0] ?? '']) {
      const here = suites.length > 1 ? people.filter(p => p.suite === suite) : people;
      if (here.length) out.push({ name: here[0].name, suite, people: here });
    }
  }
  return out;
}

/** Plain words for a NAICS code (first two digits), so an agent sees "Restaurant" not "722511". */
export function naicsLabel(code?: string | null): string {
  const c = (code || '').trim();
  if (c.startsWith('722')) return 'Food and drink';
  if (c.startsWith('721')) return 'Lodging';
  if (c.startsWith('6214') || c.startsWith('6211') || c.startsWith('6212') || c.startsWith('6213')) return 'Medical';
  const two = c.slice(0, 2);
  const MAP: Record<string, string> = {
    '23': 'Contractor', '31': 'Maker', '32': 'Maker', '33': 'Maker', '42': 'Wholesale', '44': 'Retail', '45': 'Retail',
    '48': 'Transport', '49': 'Warehouse', '51': 'Media and telecom', '52': 'Finance', '53': 'Real estate and rental',
    '54': 'Professional services', '56': 'Business services', '61': 'Education', '62': 'Health and care', '71': 'Recreation',
    '81': 'Personal services', '92': 'Government',
  };
  return MAP[two] || '';
}
