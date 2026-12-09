#!/usr/bin/env node
/**
 * address-recover-backfill — find a street address for Property DB rows that came in without one.
 *
 *   npx tsx scripts/address-recover-backfill.mts                       PREVIEW (default): reads Gmail + flyers, writes preview.json, changes nothing
 *   npx tsx scripts/address-recover-backfill.mts --since=2026-11-04    only rows created on/after this date (default 2026-11-04)
 *   npx tsx scripts/address-recover-backfill.mts --limit=40            stop after N rows
 *   npx tsx scripts/address-recover-backfill.mts --commit              SAVE what preview.json holds (only rows still without an address)
 *   npx tsx scripts/address-recover-backfill.mts --rollback=<folder>   put the saved rows back as they were
 *
 * Files go to ~/Documents/CRECO/Backups/address-recover-<date>/ : preview.json, before.json (rows as they were), applied.json.
 * Never overwrites an address; skips a row whose recovered address already belongs to another property.
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
for (const line of readFileSync(join(ROOT, '.env.local'), 'utf8').split('\n')) {
  const t = line.trim();
  if (!t || t.startsWith('#')) continue;
  const eq = t.indexOf('=');
  if (eq < 1) continue;
  let v = t.slice(eq + 1).trim();
  if (/^["'].*["']$/.test(v)) v = v.slice(1, -1);
  const k = t.slice(0, eq).trim();
  if (!(k in process.env)) process.env[k] = v;
}
const arg = (n: string) => process.argv.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3);
const has = (n: string) => process.argv.includes(`--${n}`);

const { getBrokerAccessToken, listMessageIds, fetchEmail } = await import('../src/lib/broker-ingest/gmail');
const { recoverAddress, recoveryNote } = await import('../src/lib/broker-ingest/address-recover');
const { thinListingTitle } = await import('../src/lib/broker-ingest/pipeline');
const { dedupKey } = await import('../src/lib/broker-ingest/upsert');

const KEY = process.env.SUPABASE_SERVICE_ROLE_KEY!;
const REST = process.env.NEXT_PUBLIC_SUPABASE_URL + '/rest/v1';
const H = { apikey: KEY, Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' };
const today = new Date().toISOString().slice(0, 10);
const dir = arg('dir') ?? join(homedir(), 'Documents/CRECO/Backups', `address-recover-${today}`);
mkdirSync(dir, { recursive: true });
const rest = async (path: string, init?: RequestInit) => {
  const r = await fetch(REST + path, { ...init, headers: { ...H, ...(init?.headers as object) } });
  if (!r.ok) throw new Error(`${r.status} ${path.slice(0, 80)} ${(await r.text()).slice(0, 200)}`);
  return r.status === 204 ? null : r.json();
};

// ───────────────────────────── rollback ─────────────────────────────
if (arg('rollback')) {
  const from = arg('rollback')!;
  const before = JSON.parse(readFileSync(join(from, 'before.json'), 'utf8')) as Array<Record<string, unknown>>;
  for (const b of before) {
    await rest(`/crm_prospective_properties?id=eq.${b.id}`, { method: 'PATCH', body: JSON.stringify({ address: b.address, city: b.city, zip: b.zip, notes: b.notes, address_key: b.address_key }) });
  }
  console.log(`Rolled back ${before.length} row(s) from ${from}`);
  process.exit(0);
}

// ───────────────────────────── commit ─────────────────────────────
if (has('commit')) {
  const preview = JSON.parse(readFileSync(join(dir, 'preview.json'), 'utf8')) as Array<any>;
  const found = preview.filter((p) => p.address);
  const before: any[] = [];
  const applied: any[] = [];
  let skipped = 0;
  for (const p of found) {
    const rows = (await rest(`/crm_prospective_properties?id=eq.${p.id}&select=id,name,address,city,zip,notes,address_key`)) as any[];
    const row = rows[0];
    if (!row || (row.address && String(row.address).trim())) { skipped++; console.log(`skip (already has an address): ${p.name}`); continue; }
    const key = dedupKey(row.name, p.address);
    if (key) {
      const clash = (await rest(`/crm_prospective_properties?address_key=eq.${encodeURIComponent(key)}&id=neq.${p.id}&select=id,name&limit=1`)) as any[];
      if (clash.length) { skipped++; console.log(`skip (that address is already property "${clash[0].name}"): ${p.name} -> ${p.address}`); continue; }
    }
    before.push({ id: row.id, address: row.address ?? null, city: row.city ?? null, zip: row.zip ?? null, notes: row.notes ?? null, address_key: row.address_key ?? null });
    const note = recoveryNote({ address: p.address, city: p.city, zip: p.zip, via: p.via });
    const patch: Record<string, unknown> = { address: p.address, address_key: key || null, notes: row.notes ? `${row.notes}\n${note}` : note };
    if (!row.city && p.city) patch.city = p.city;
    if (!row.zip && p.zip) patch.zip = p.zip;
    await rest(`/crm_prospective_properties?id=eq.${p.id}&or=(address.is.null,address.eq.)`, { method: 'PATCH', body: JSON.stringify(patch) });
    applied.push({ id: p.id, name: p.name, address: p.address });
  }
  writeFileSync(join(dir, 'before.json'), JSON.stringify(before, null, 2));
  writeFileSync(join(dir, 'applied.json'), JSON.stringify(applied, null, 2));
  console.log(`Saved ${applied.length} address(es), skipped ${skipped}. Undo: npx tsx scripts/address-recover-backfill.mts --rollback=${dir}`);
  process.exit(0);
}

// ───────────────────────────── preview (default) ─────────────────────────────
const since = arg('since') ?? '2026-11-04';
const limit = Number(arg('limit') ?? 200);
const rows = (await rest(`/crm_prospective_properties?select=id,name,city,zip,created_at&source=eq.broker_email&or=(address.is.null,address.eq.)&created_at=gte.${since}&order=created_at.desc&limit=${limit}`)) as any[];
console.log(`${rows.length} row(s) without an address since ${since}`);
const wanted = new Map<string, any>();
for (const r of rows) wanted.set(String(r.name || '').toLowerCase().trim(), r);

const token = await getBrokerAccessToken();
const ids = await listMessageIds(token, 'label:"Property DB" newer_than:90d', 500);
const out: any[] = [];
const done = new Set<string>();
let noEmail = 0;
for (const id of ids) {
  if (done.size >= wanted.size) break;
  const e = await fetchEmail(token, id, 4);
  if (!e) continue;
  const title = (thinListingTitle(e.subject) ?? '').toLowerCase().trim();
  const row = wanted.get(title);
  if (!row || done.has(row.id)) continue;
  done.add(row.id);
  let rec = null as Awaited<ReturnType<typeof recoverAddress>>;
  try { rec = await recoverAddress(e, e.images); } catch (err) { console.log('  error', (err as Error).message.slice(0, 100)); }
  out.push({ id: row.id, name: row.name, subject: e.subject, from: e.from, address: rec?.address ?? null, city: rec?.city ?? row.city ?? null, zip: rec?.zip ?? null, via: rec?.via ?? null });
  console.log(`${rec ? '✔' : '·'} ${String(row.name).slice(0, 55).padEnd(55)} ${rec ? `${rec.address} (${rec.via})` : '(nothing printed)'}`);
}
for (const r of rows) if (!done.has(r.id)) { noEmail++; out.push({ id: r.id, name: r.name, address: null, via: null, reason: 'email not matched by title' }); }
writeFileSync(join(dir, 'preview.json'), JSON.stringify(out, null, 2));
const got = out.filter((o) => o.address).length;
console.log(`\nPreview: ${got} of ${rows.length} would get an address (${noEmail} rows had no matching email by title). Nothing was saved.\nFile: ${join(dir, 'preview.json')}\nTo save: npx tsx scripts/address-recover-backfill.mts --commit`);
