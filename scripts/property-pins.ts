/**
 * Move Property DB pins onto their buildings using the state's address points (see lib/property-map/locate).
 *
 *   tsx scripts/property-pins.ts <outDir>              read-only: writes pins.json (old + new for every change)
 *   tsx scripts/property-pins.ts <outDir> --write      applies pins.json; a row is changed only if its pin is
 *                                                      still the one recorded there
 *   tsx scripts/property-pins.ts <outDir> --rollback   puts the recorded old pins back
 */
import fs from 'node:fs';
import path from 'node:path';
import { createClient } from '@supabase/supabase-js';
import { locate } from '../src/lib/property-map/locate';
import { km } from '../src/lib/broker-ingest/geocode-util';

const env = Object.fromEntries(fs.readFileSync('.env.local', 'utf8').split('\n').filter(l => l.includes('=') && !l.startsWith('#'))
  .map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1).replace(/^["']|["']$/g, '')]));
const db = createClient(env.NEXT_PUBLIC_SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);

interface Change { id: string; address: string; from: [number, number] | null; to: [number, number]; source: string; metres: number | null }

async function main() {
  const [outDir, mode] = process.argv.slice(2);
  if (!outDir) throw new Error('give an output folder');
  const file = path.join(outDir, 'pins.json');

  if (mode === '--write' || mode === '--rollback') {
    const changes: Change[] = JSON.parse(fs.readFileSync(file, 'utf8'));
    let done = 0, skipped = 0;
    for (const c of changes) {
      const was = mode === '--write' ? c.from : c.to;
      const now = mode === '--write' ? c.to : c.from;
      let q = db.from('crm_prospective_properties').update({ latitude: now?.[0] ?? null, longitude: now?.[1] ?? null }).eq('id', c.id);
      q = was ? q.eq('latitude', was[0]).eq('longitude', was[1]) : q.is('latitude', null);
      const { data, error } = await q.select('id');
      if (error) throw error;
      if (data?.length) done++; else skipped++;
    }
    console.log({ mode, done, skipped });
    return;
  }

  const rows: { id: string; address: string | null; city: string | null; zip: string | null; latitude: number | null; longitude: number | null }[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await db.from('crm_prospective_properties').select('id,address,city,zip,latitude,longitude')
      .eq('business_unit', 'commercial').order('id').range(from, from + 999);
    if (error) throw error;
    rows.push(...data);
    if (data.length < 1000) break;
  }

  const changes: Change[] = [];
  const tally = { rows: rows.length, noStreetNumber: 0, address: 0, notFound: 0, errors: 0 };
  let next = 0;
  const worker = async () => {
    while (next < rows.length) {
      const r = rows[next++];
      if (!/^\s*\d+[A-Za-z]?\s+\S/.test(r.address ?? '')) { tally.noStreetNumber++; continue; }
      const near = r.latitude != null && r.longitude != null ? { lat: Number(r.latitude), lng: Number(r.longitude) } : null;
      let hit = null;
      try { hit = await locate(r, near); }
      catch { try { await new Promise(res => setTimeout(res, 2000)); hit = await locate(r, near); } catch { tally.errors++; continue; } }
      if (!hit) { tally.notFound++; continue; }
      tally[hit.source]++;
      changes.push({
        id: r.id, address: r.address!, from: near ? [r.latitude!, r.longitude!] : null,
        to: [Number(hit.lat.toFixed(6)), Number(hit.lng.toFixed(6))], source: hit.source,
        metres: near ? Math.round(km(near, hit) * 1000) : null,
      });
      if (next % 250 === 0) console.log(next, 'of', rows.length);
    }
  };
  await Promise.all(Array.from({ length: 5 }, worker));
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(changes));
  const moved = changes.filter(c => c.metres != null).map(c => c.metres!).sort((a, b) => a - b);
  console.log({ ...tally, newPins: changes.filter(c => !c.from).length, movedOver30m: moved.filter(m => m > 30).length, medianMoveM: moved[Math.floor(moved.length / 2)], over500m: moved.filter(m => m > 500).length });
}
main().catch(e => { console.error(e.message); process.exit(1); });
