'use client';

/**
 * Property DB map: aerial photo, the buildings in view beside it, and a building panel that says who is
 * there. Agents step through buildings with Next / Prev (or the arrow keys) without leaving the map.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Map as LeafletMap, LayerGroup, CircleMarker, TileLayer } from 'leaflet';
import 'leaflet/dist/leaflet.css';
import { toBuildings, sameBusiness, groupByCompany, type Building, type MappableProperty } from '@/lib/property-map/buildings';
import { brokerPhone } from '@/lib/property-filters';
import StarButton from '@/components/crm/StarButton';

type Contactish = { first_name?: string | null; last_name?: string | null; business_name?: string | null; phone?: string | null; cell_phone?: string | null };
export interface MapRecord extends MappableProperty {
  suite?: string; state?: string; asset_type?: string; size_sf?: number | null; available_sf?: number | null;
  asking_rate?: string | number | null; sale_price?: number | null; listing_company?: string; listing_agent_name?: string;
  owner_name?: string; owner?: Contactish | null; notes?: string; vacancy_status?: string;
}

interface Permit { name: string; suite: string; kind: string; since: string | null }
interface CrmTenant { id: string; name: string; person: string; type: string; phone: string; suite: string }
interface Edit { name: string; suite: string; hidden: boolean }
interface Roster { permits: Permit[]; contacts: CrmTenant[]; permits_error?: boolean; searchable?: boolean }

interface Props {
  properties: MapRecord[];
  starred: ReadonlySet<string>;
  onToggleStar: (id: string) => void;
  onOpen: (p: MapRecord) => void;
  businessUnit: string;
  authToken?: string;
  onToast: (msg: string) => void;
  isMobile?: boolean;
  /** The full property card is open above the map: leave the keyboard to it. */
  modalOpen?: boolean;
}

const TYPE_COLORS: Record<string, string> = {
  Retail: '#f59e0b', Office: '#3b82f6', Industrial: '#94a3b8', Land: '#22c55e',
  Multifamily: '#a855f7', 'Mixed-Use': '#ec4899', Medical: '#06b6d4', Flex: '#f97316',
};
const pinColor = (t?: string) => TYPE_COLORS[t ?? ''] ?? '#c9922c';

// Aerial imagery and street names. With NEXT_PUBLIC_ESRI_API_KEY (ArcGIS Location Platform) the tiles are
// the licensed, metered ones. Without it the preview uses Esri's open tile servers: set the key before the
// team gets this. The key is visible in the browser by design, so restrict it to our sites in Esri.
const ESRI_KEY = (process.env.NEXT_PUBLIC_ESRI_API_KEY ?? '').trim();
const ESRI = 'https://server.arcgisonline.com/ArcGIS/rest/services';
const ESRI_CREDIT = 'Powered by <a href="https://www.esri.com" target="_blank" rel="noopener noreferrer">Esri</a> | Esri, Maxar, Earthstar Geographics and the GIS User Community';
interface Layer { url: string; attribution: string; tileSize?: number; zoomOffset?: number }
const SATELLITE: Layer[] = ESRI_KEY
  ? [
    { url: `https://ibasemaps-api.arcgis.com/arcgis/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}?token=${ESRI_KEY}`, attribution: ESRI_CREDIT },
    // Street and place names, drawn over the photo. These come as 512px tiles.
    { url: `https://static-map-tiles-api.arcgis.com/arcgis/rest/services/static-basemap-tiles-service/v1/arcgis/imagery-labels/static/tile/{z}/{y}/{x}?token=${ESRI_KEY}`, attribution: '', tileSize: 512, zoomOffset: -1 },
  ]
  : [
    { url: `${ESRI}/World_Imagery/MapServer/tile/{z}/{y}/{x}`, attribution: ESRI_CREDIT },
    { url: `${ESRI}/Reference/World_Transportation/MapServer/tile/{z}/{y}/{x}`, attribution: '' },
    { url: `${ESRI}/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}`, attribution: '' },
  ];
const LAYERS: Record<'satellite' | 'streets', Layer[]> = {
  satellite: SATELLITE,
  streets: [{ url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png', attribution: '&copy; OpenStreetMap contributors' }],
};

const EDITS_KEY = 'crm:propmap:edits:v1';
const readLocalEdits = (): Record<string, Edit[]> => { try { return JSON.parse(localStorage.getItem(EDITS_KEY) || '{}'); } catch { return {}; } };
const norm = (s: string) => s.toUpperCase().replace(/\b(LLC|INC|LP|LTD|PLLC|PC|CO)\b/g, '').replace(/[^A-Z0-9]/g, '');

/** Where the agent was looking, kept while the page stays open. */
let lastView: { lat: number; lng: number; zoom: number; sig: string } | null = null;

/** Pins shrink when zoomed out, so a whole city is not one blanket of dots. */
const pinRadius = (zoom: number, many: boolean) => (zoom >= 15 ? 7 : zoom >= 13 ? 5 : 3.5) + (many ? 2 : 0);

const money = (n?: number | null) => (n == null ? '' : n >= 1_000_000 ? `$${(n / 1_000_000).toFixed(2)}M` : `$${n.toLocaleString()}`);
const priceOf = (p: MapRecord) => (p.sale_price ? money(p.sale_price) : p.asking_rate ? String(p.asking_rate) : '');
const ownerOf = (records: MapRecord[]) => {
  for (const p of records) {
    const o = p.owner;
    const name = o ? `${o.first_name ?? ''} ${o.last_name ?? ''}`.trim() || o.business_name || '' : p.owner_name || '';
    if (name) return { name, phone: o?.phone || o?.cell_phone || '' };
  }
  return null;
};
const appraisedOf = (records: MapRecord[]) => {
  for (const p of records) {
    const m = p.notes?.match(/\[County Appraisal[^\]]*\][^\n]*?Market \$([\d,]+)/);
    if (m) return `$${m[1]}`;
  }
  return '';
};

export default function PropertyAerialMap({ properties, starred, onToggleStar, onOpen, businessUnit, authToken, onToast, isMobile = false, modalOpen = false }: Props) {
  const buildings = useMemo(() => toBuildings(properties), [properties]);
  const unmapped = useMemo(() => properties.filter(p => !Number.isFinite(p.latitude as number) || !Number.isFinite(p.longitude as number)).length, [properties]);
  const byKey = useMemo(() => new Map(buildings.map(b => [b.key, b])), [buildings]);

  const [base, setBase] = useState<'satellite' | 'streets'>('satellite');
  const [full, setFull] = useState(false);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [queue, setQueue] = useState<string[]>([]);
  const [inView, setInView] = useState<Building<MapRecord>[]>([]);
  const [ready, setReady] = useState(false);
  const selected = selectedKey ? byKey.get(selectedKey) ?? null : null;

  const elRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<LeafletMap | null>(null);
  const LRef = useRef<typeof import('leaflet') | null>(null);
  const markersRef = useRef<LayerGroup | null>(null);
  const tilesRef = useRef<TileLayer[]>([]);
  const markerByKey = useRef(new Map<string, CircleMarker>());
  const buildingsRef = useRef(buildings);
  buildingsRef.current = buildings;

  const sig = useMemo(() => buildings.map(b => b.key).sort().join('~'), [buildings]);
  const sigRef = useRef(sig);
  sigRef.current = sig;

  const refreshInView = useCallback(() => {
    const map = mapRef.current;
    if (!map) return;
    const bounds = map.getBounds(), c = map.getCenter();
    const dist = (b: Building) => (b.lat - c.lat) ** 2 + (b.lng - c.lng) ** 2;
    setInView(buildingsRef.current.filter(b => bounds.contains([b.lat, b.lng])).sort((a, b) => dist(a) - dist(b)) as Building<MapRecord>[]);
    lastView = { lat: c.lat, lng: c.lng, zoom: map.getZoom(), sig: sigRef.current };
  }, []);

  const select = useCallback((key: string, order?: string[]) => {
    const b = buildingsRef.current.find(x => x.key === key);
    const map = mapRef.current;
    if (!b || !map) return;
    // The walking order is fixed when a building is first picked, so Next does not reshuffle as the map moves.
    if (order) setQueue(order);
    setSelectedKey(key);
    map.setView([b.lat, b.lng], Math.max(map.getZoom(), 18), { animate: false });
  }, []);
  const orderFromView = useCallback((key: string) => {
    const map = mapRef.current;
    const all = buildingsRef.current;
    const from = all.find(b => b.key === key);
    if (!map || !from) return [key];
    // Nearest-first from the building picked: "Next" walks down the street.
    const d = (b: Building) => (b.lat - from.lat) ** 2 + (b.lng - from.lng) ** 2;
    return [...all].sort((a, b) => d(a) - d(b)).slice(0, 100).map(b => b.key);
  }, []);

  // Create the map once.
  useEffect(() => {
    let cancelled = false;
    let ro: ResizeObserver | null = null;
    (async () => {
      const L = (await import('leaflet')).default;
      if (cancelled || !elRef.current || mapRef.current) return;
      LRef.current = L;
      const map = L.map(elRef.current, { preferCanvas: true, maxZoom: 20, zoomControl: window.innerWidth >= 768 }).setView([29.55, -98.5], 9);
      mapRef.current = map;
      markersRef.current = L.layerGroup().addTo(map);
      map.on('moveend', refreshInView);
      map.on('zoomend', () => {
        for (const [key, m] of markerByKey.current) {
          const b = buildingsRef.current.find(x => x.key === key);
          m.setRadius(pinRadius(map.getZoom(), (b?.records.length ?? 1) > 1));
        }
      });
      ro = new ResizeObserver(() => { mapRef.current?.invalidateSize(); });
      ro.observe(elRef.current);
      setReady(true);
    })();
    return () => {
      cancelled = true;
      ro?.disconnect();
      mapRef.current?.remove();
      mapRef.current = null;
      // A rebuilt map starts empty: clearing this makes the tiles and pins draw again.
      setReady(false);
    };
  }, [refreshInView]);

  // Opening Map view brings the whole map on screen (it sits below the search and filter chips).
  useEffect(() => {
    if (ready && !isMobile) wrapRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, [ready, isMobile]);

  useEffect(() => {
    const L = LRef.current, map = mapRef.current;
    if (!ready || !L || !map) return;
    tilesRef.current.forEach(t => t.remove());
    tilesRef.current = LAYERS[base].map(l => L.tileLayer(l.url, {
      attribution: l.attribution, maxZoom: 20, maxNativeZoom: 19,
      ...(l.tileSize ? { tileSize: l.tileSize, zoomOffset: l.zoomOffset } : {}),
    }).addTo(map));
  }, [base, ready]);

  // Frame the matches whenever the set of buildings changes (a filter or search), not on every click.
  useEffect(() => {
    const L = LRef.current, map = mapRef.current;
    if (!ready || !L || !map) return;
    if (lastView && lastView.sig === sig) map.setView([lastView.lat, lastView.lng], lastView.zoom, { animate: false });
    else if (buildings.length > 300) {
      // The whole database is statewide: open on the middle of where most of it is, close enough to work.
      const mid = (arr: number[]) => arr.sort((a, b) => a - b)[Math.floor(arr.length / 2)];
      map.setView([mid(buildings.map(b => b.lat)), mid(buildings.map(b => b.lng))], 11, { animate: false });
    } else if (buildings.length) {
      const q = (arr: number[], f: number) => arr[Math.floor(f * (arr.length - 1))];
      const lats = buildings.map(b => b.lat).sort((a, b) => a - b), lngs = buildings.map(b => b.lng).sort((a, b) => a - b);
      const trim = buildings.length >= 25 ? 0.03 : 0;
      map.fitBounds(L.latLngBounds([q(lats, trim), q(lngs, trim)], [q(lats, 1 - trim), q(lngs, 1 - trim)]).pad(0.15), { maxZoom: 18, animate: false });
    }
    refreshInView();
  }, [sig, ready]); // eslint-disable-line react-hooks/exhaustive-deps

  // Pins.
  useEffect(() => {
    const L = LRef.current, layer = markersRef.current;
    if (!ready || !L || !layer) return;
    layer.clearLayers();
    markerByKey.current.clear();
    for (const b of buildings) {
      const star = b.records.some(r => starred.has(r.id));
      const m = L.circleMarker([b.lat, b.lng], {
        radius: pinRadius(mapRef.current?.getZoom() ?? 11, b.records.length > 1), color: star ? '#111827' : '#fff', weight: star ? 3 : 1.5,
        fillColor: pinColor((b.records[0] as MapRecord).asset_type), fillOpacity: 0.95,
      });
      m.bindTooltip(`${b.title}${b.records.length > 1 ? ` · ${b.records.length} records` : ''}`, { direction: 'top', offset: [0, -6] });
      m.on('click', () => select(b.key, orderFromView(b.key)));
      m.addTo(layer);
      markerByKey.current.set(b.key, m);
    }
  }, [buildings, starred, ready, select, orderFromView]);

  // Ring around the building being looked at; the dot itself goes hollow so the roof shows through.
  useEffect(() => {
    const L = LRef.current, map = mapRef.current;
    if (!ready || !L || !map || !selected) return;
    const ring = L.circleMarker([selected.lat, selected.lng], { radius: 22, color: '#facc15', weight: 4, fill: false, interactive: false }).addTo(map);
    const dot = markerByKey.current.get(selected.key);
    dot?.setStyle({ fillOpacity: 0.25 });
    return () => { ring.remove(); dot?.setStyle({ fillOpacity: 0.95 }); };
  }, [selected, ready, buildings, starred]);

  const index = selectedKey ? queue.indexOf(selectedKey) : -1;
  const step = useCallback((delta: number) => {
    const usable = queue.filter(k => byKey.has(k));
    if (!usable.length || !selectedKey) return;
    const i = usable.indexOf(selectedKey);
    select(usable[(i + delta + usable.length) % usable.length]);
  }, [queue, byKey, selectedKey, select]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (modalOpen) return;
      const t = e.target as HTMLElement | null;
      if (t && /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName)) return;
      if (t?.closest?.('.leaflet-container')) return; // arrows pan the map when it has focus
      if (e.key === 'Escape') { if (selectedKey) setSelectedKey(null); else setFull(false); }
      else if (selectedKey && e.key === 'ArrowRight') step(1);
      else if (selectedKey && e.key === 'ArrowLeft') step(-1);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [selectedKey, step, modalOpen]);

  useEffect(() => {
    panelRef.current?.scrollTo({ top: 0 });
    if (isMobile && selectedKey) panelRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, [selectedKey, isMobile]);

  const height = full ? '100%' : 'clamp(520px, calc(100vh - 170px), 920px)';
  const wrap: React.CSSProperties = full
    ? { position: 'fixed', inset: 0, zIndex: 900, background: 'var(--k-fff)', display: 'flex', flexDirection: isMobile ? 'column' : 'row' }
    : { display: 'flex', flexDirection: isMobile ? 'column' : 'row', border: '1px solid var(--k-e5e7eb)', borderRadius: 14, overflow: 'hidden', background: 'var(--k-fff)', ...(isMobile ? {} : { height }) };
  const sideStyle: React.CSSProperties = isMobile
    ? { order: 2, maxHeight: full ? '48%' : undefined, overflowY: full ? 'auto' : 'visible', borderTop: '1px solid var(--k-e5e7eb)' }
    : { width: 360, flexShrink: 0, overflowY: 'auto', borderRight: '1px solid var(--k-e5e7eb)' };
  const mapBtn = (on: boolean): React.CSSProperties => ({
    border: 'none', borderRadius: 8, padding: '0 12px', minHeight: isMobile ? 44 : 34, fontSize: 13, fontWeight: 700, cursor: 'pointer',
    background: on ? '#c9922c' : '#fff', color: on ? '#fff' : '#374151', boxShadow: '0 1px 4px rgba(0,0,0,.35)', fontFamily: "'DM Sans',sans-serif",
  });

  return (
    <div style={{ fontFamily: "'DM Sans',sans-serif" }}>
      {unmapped > 0 && !full && (
        <div style={{ fontSize: 12, color: 'var(--k-9ca3af)', marginBottom: 8 }}>
          {unmapped.toLocaleString()} of these records have no map pin yet, so they are only in List view.
        </div>
      )}
      <div ref={wrapRef} style={wrap}>
        <div ref={panelRef} style={sideStyle}>
          {selected ? (
            <BuildingPanel key={selected.key} building={selected as Building<MapRecord>} businessUnit={businessUnit} authToken={authToken}
              onToast={onToast} onOpen={onOpen} starred={starred} onToggleStar={onToggleStar} isMobile={isMobile}
              position={index >= 0 ? `${index + 1} of ${queue.length}` : ''} onPrev={() => step(-1)} onNext={() => step(1)} onClose={() => setSelectedKey(null)} />
          ) : (
            <div>
              <div style={{ padding: '12px 14px', fontSize: 13, color: 'var(--k-6b7280)', fontWeight: 600, borderBottom: '1px solid var(--k-f3f4f6)' }}>
                {inView.length.toLocaleString()} building{inView.length === 1 ? '' : 's'} in this view
                {inView.length > 60 ? ' · showing the 60 nearest the centre, zoom in to narrow' : ''}
              </div>
              {inView.slice(0, 60).map(b => {
                const first = b.records[0];
                return (
                  <button key={b.key} onClick={() => select(b.key, orderFromView(b.key))}
                    onMouseEnter={() => markerByKey.current.get(b.key)?.openTooltip()} onMouseLeave={() => markerByKey.current.get(b.key)?.closeTooltip()}
                    style={{ display: 'block', width: '100%', textAlign: 'left', background: 'transparent', border: 'none', borderBottom: '1px solid var(--k-f3f4f6)', padding: '10px 14px', cursor: 'pointer', fontFamily: 'inherit' }}>
                    <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                      <span style={{ width: 10, height: 10, borderRadius: '50%', background: pinColor(first.asset_type), flexShrink: 0 }} />
                      <span style={{ fontSize: 13.5, fontWeight: 700, color: 'var(--k-1a1a1a)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{b.title}</span>
                    </div>
                    <div style={{ fontSize: 12, color: 'var(--k-9ca3af)', marginTop: 2, paddingLeft: 18 }}>
                      {[b.cityLine, first.asset_type, b.records.length > 1 ? `${b.records.length} records` : priceOf(first)].filter(Boolean).join(' · ')}
                    </div>
                  </button>
                );
              })}
              {ready && inView.length === 0 && (
                <div style={{ padding: 20, fontSize: 13, color: 'var(--k-9ca3af)' }}>No buildings here. Zoom out or move the map.</div>
              )}
            </div>
          )}
        </div>

        <div style={{ position: 'relative', flex: 1, minWidth: 0, order: isMobile ? 1 : undefined, height: isMobile ? (full ? undefined : '56vh') : '100%', minHeight: isMobile ? 320 : undefined, isolation: 'isolate' }}>
          <div ref={elRef} style={{ position: 'absolute', inset: 0, background: '#1f2937' }} />
          <div style={{ position: 'absolute', top: 10, right: 10, zIndex: 1000, display: 'flex', gap: 6 }}>
            <button style={mapBtn(base === 'satellite')} aria-pressed={base === 'satellite'} onClick={() => setBase('satellite')}>Satellite</button>
            <button style={mapBtn(base === 'streets')} aria-pressed={base === 'streets'} onClick={() => setBase('streets')}>Streets</button>
            <button style={mapBtn(false)} onClick={() => setFull(f => !f)}>{full ? 'Exit full screen' : 'Full screen'}</button>
          </div>
        </div>
      </div>
    </div>
  );
}

function BuildingPanel({ building, businessUnit, authToken, onToast, onOpen, starred, onToggleStar, isMobile, position, onPrev, onNext, onClose }: {
  building: Building<MapRecord>; businessUnit: string; authToken?: string; onToast: (m: string) => void; onOpen: (p: MapRecord) => void;
  starred: ReadonlySet<string>; onToggleStar: (id: string) => void; isMobile: boolean; position: string;
  onPrev: () => void; onNext: () => void; onClose: () => void;
}) {
  const [roster, setRoster] = useState<Roster | null>(null);
  const [failed, setFailed] = useState(false);
  const [edits, setEdits] = useState<Edit[]>([]);
  const [deviceOnly, setDeviceOnly] = useState(false);
  const [showGone, setShowGone] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const [openCompany, setOpenCompany] = useState('');
  const [name, setName] = useState('');
  const [suite, setSuite] = useState('');
  const [savedNames, setSavedNames] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState('');
  const first = building.records[0];
  const headers = useMemo(() => {
    const h: Record<string, string> = {};
    if (authToken) h.Authorization = `Bearer ${authToken}`;
    return h;
  }, [authToken]);

  useEffect(() => {
    let live = true;
    // A short wait so stepping quickly through buildings does not fire a lookup for each one passed.
    const timer = setTimeout(async () => {
      try {
        const [r, e] = await Promise.all([
          fetch(`/api/crm/property-map/tenants?id=${first.id}`, { headers }).then(async res => { if (!res.ok) throw new Error(); return res.json(); }),
          fetch(`/api/crm/property-map/edits?business_unit=${businessUnit}&building=${encodeURIComponent(building.key)}`, { headers }).then(res => res.json()),
        ]);
        if (!live) return;
        setRoster(r);
        if (e.setup_needed) { setDeviceOnly(true); setEdits(readLocalEdits()[building.key] ?? []); }
        else setEdits(e.rows ?? []);
      } catch { if (live) setFailed(true); }
    }, 250);
    return () => { live = false; clearTimeout(timer); };
  }, [building.key, first.id, headers, businessUnit]);

  const same = (a: { name: string; suite: string }, b: { name: string; suite: string }) => a.name === b.name && a.suite === b.suite;
  const saveEdit = async (edit: Edit, remove = false) => {
    const next = [...edits.filter(x => !same(x, edit)), ...(remove ? [] : [edit])];
    const before = edits;
    setEdits(next);
    if (deviceOnly) {
      try { localStorage.setItem(EDITS_KEY, JSON.stringify({ ...readLocalEdits(), [building.key]: next })); } catch { onToast('This device would not save that'); }
      return;
    }
    const res = await fetch(`/api/crm/property-map/edits?business_unit=${businessUnit}`, {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ building: building.key, ...edit, remove }),
    }).then(r => r.json()).catch(() => null);
    if (!res?.ok) { setEdits(before); onToast('Could not save that change'); }
  };

  const saveContact = async (t: { name: string; suite: string }) => {
    setBusy(t.name);
    try {
      const found = await fetch(`/api/crm/contacts?business_unit=${businessUnit}&q=${encodeURIComponent(t.name)}`, { headers }).then(r => r.json());
      const exists = (found.contacts ?? []).some((c: { business_name?: string }) => norm(c.business_name ?? '') === norm(t.name));
      if (exists) { onToast(`${t.name} is already a contact`); setSavedNames(s => new Set(s).add(t.name)); return; }
      const street = (first.address ?? '').split(',')[0].replace(/\s+(ste|suite|unit|#).*$/i, '');
      const res = await fetch(`/api/crm/contacts?business_unit=${businessUnit}`, {
        method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ business_name: t.name, type: 'Tenant', lead_source: 'Property map', address: t.suite ? `${street} Ste ${t.suite}` : street, city: first.city, state: first.state || 'TX', zip: first.zip }),
      });
      if (!res.ok) throw new Error();
      setSavedNames(s => new Set(s).add(t.name));
      onToast(`${t.name} saved to Contacts`);
    } catch { onToast('Could not save the contact'); }
    finally { setBusy(''); }
  };

  const addByHand = (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) { onToast('Type the business name first'); return; }
    void saveEdit({ name: name.trim(), suite: suite.trim(), hidden: false });
    setName(''); setSuite('');
  };

  // One list: CRM contacts first (we know them), then hand-added, then the state's list.
  const rows = useMemo(() => {
    if (!roster) return [];
    const gone = new Set(edits.filter(e => e.hidden).map(e => `${e.name}|${e.suite}`));
    // A business already in Contacts is shown once, as the CRM contact.
    const known = (x: { name: string; suite: string }) => roster.contacts.some(c => sameBusiness(c, x));
    return [
      ...groupByCompany(roster.contacts).map(g => {
        const one = g.people.length === 1 ? g.people[0] : null;
        const types = [...new Set(g.people.map(p => p.type).filter(Boolean))].join(', ');
        return { source: 'crm' as const, name: g.name, suite: g.suite, detail: one ? [one.type, one.person].filter(Boolean).join(' · ') : types, phone: one?.phone ?? '', gone: false, people: one ? undefined : g.people };
      }),
      ...edits.filter(e => !e.hidden && !known(e)).map(e => ({ source: 'added' as const, name: e.name, suite: e.suite, detail: 'Added by an agent', phone: '', gone: false, people: undefined })),
      ...roster.permits.filter(p => !known(p)).map(p => ({ source: 'state' as const, name: p.name, suite: p.suite, detail: [p.kind, p.since ? `since ${p.since}` : ''].filter(Boolean).join(' · '), phone: '', gone: gone.has(`${p.name}|${p.suite}`), people: undefined })),
    ];
  }, [roster, edits]);
  const present = rows.filter(r => !r.gone);
  // A long roster (an office tower, a coworking floor) is folded so the listing and owner stay in reach.
  const SHORT = 8;
  const shown = showGone ? rows : showAll ? present : present.slice(0, SHORT);
  const goneCount = rows.length - present.length;

  const owner = ownerOf(building.records);
  const appraised = appraisedOf(building.records);
  const h: React.CSSProperties = { fontSize: 11, fontWeight: 800, letterSpacing: .8, textTransform: 'uppercase', color: 'var(--k-9ca3af)', margin: '16px 0 6px' };
  const btn: React.CSSProperties = { border: '1px solid var(--k-e5e7eb)', background: 'var(--k-fff)', color: 'var(--k-374151)', borderRadius: 8, padding: '0 10px', minHeight: isMobile ? 44 : 30, fontSize: 12.5, fontWeight: 600, cursor: 'pointer', fontFamily: 'inherit', textDecoration: 'none', display: 'inline-flex', alignItems: 'center', whiteSpace: 'nowrap' };
  const input: React.CSSProperties = { border: '1px solid var(--k-e5e7eb)', borderRadius: 8, padding: '0 10px', minHeight: isMobile ? 44 : 32, fontSize: isMobile ? 16 : 13, background: 'var(--k-fff)', color: 'var(--k-111)', fontFamily: 'inherit', minWidth: 0 };
  const coords = `${building.lat},${building.lng}`;

  return (
    <div style={{ paddingBottom: 16 }}>
      <div style={{ position: 'sticky', top: 0, zIndex: 1, background: 'var(--k-fff)', borderBottom: '1px solid var(--k-f3f4f6)', padding: '8px 14px', display: 'flex', gap: 6, alignItems: 'center' }}>
        <button style={btn} onClick={onClose}>← List</button>
        <span style={{ flex: 1, textAlign: 'center', fontSize: 12, color: 'var(--k-9ca3af)' }}>{position}</span>
        <button style={btn} onClick={onPrev} aria-label="Previous building">‹ Prev</button>
        <button style={btn} onClick={onNext} aria-label="Next building">Next ›</button>
      </div>
      <div style={{ padding: '12px 14px 0' }}>
        <div style={{ fontSize: 18, fontWeight: 700, color: 'var(--k-1a1a1a)', lineHeight: 1.25 }}>{building.title}</div>
        <div style={{ fontSize: 13, color: 'var(--k-6b7280)', marginTop: 2 }}>{building.cityLine}</div>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 10 }}>
          <a style={btn} target="_blank" rel="noopener noreferrer" href={`https://www.google.com/maps/@?api=1&map_action=pano&viewpoint=${coords}`}>Street View ↗</a>
          <a style={btn} target="_blank" rel="noopener noreferrer" href={`https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${building.title} ${building.cityLine} TX`)}`}>Google Maps ↗</a>
        </div>

        <div style={h}>Who is there{roster ? ` · ${present.length}` : ''}</div>
        {!roster && !failed && <div style={{ fontSize: 13, color: 'var(--k-9ca3af)' }}>Looking…</div>}
        {failed && <div style={{ fontSize: 13, color: 'var(--k-b45309)' }}>Could not look this building up. Move to another and come back.</div>}
        {roster?.permits_error && <div style={{ fontSize: 12.5, color: 'var(--k-b45309)', marginBottom: 6 }}>The state’s list did not answer, so this may be incomplete.</div>}
        {roster && present.length === 0 && (
          <div style={{ fontSize: 13, color: 'var(--k-9ca3af)' }}>
            {roster.searchable === false ? 'This record has no street number, so tenants cannot be matched.' : 'No businesses found at this address.'}
          </div>
        )}
        {shown.map(r => {
          const rowKey = `${r.source}|${r.name}|${r.suite}`;
          const open = openCompany === rowKey;
          return (
          <React.Fragment key={rowKey}>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', padding: '7px 0', borderBottom: '1px solid var(--k-f3f4f6)', opacity: r.gone ? .5 : 1 }}>
            <span style={{ width: 38, flexShrink: 0, fontSize: 12, fontWeight: 700, color: 'var(--k-9ca3af)' }}>{r.suite || '—'}</span>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--k-1a1a1a)', textDecoration: r.gone ? 'line-through' : 'none' }}>{r.name}</div>
              <div style={{ fontSize: 11.5, color: 'var(--k-9ca3af)' }}>
                {r.source === 'crm' && <span style={{ color: 'var(--k-15803d)', fontWeight: 700 }}>In CRM </span>}{r.detail}
              </div>
            </div>
            {r.phone && <a style={btn} href={`tel:${r.phone}`}>Call</a>}
            {r.people && <button style={btn} aria-expanded={open} onClick={() => setOpenCompany(open ? '' : rowKey)}>{r.people.length} people {open ? '▴' : '▾'}</button>}
            {r.source !== 'crm' && !r.gone && (savedNames.has(r.name)
              ? <span style={{ fontSize: 12, color: 'var(--k-15803d)', fontWeight: 700 }}>Saved</span>
              : <button style={btn} disabled={busy === r.name} onClick={() => saveContact(r)} title="Save to Contacts as a tenant">＋ Contact</button>)}
            {r.source === 'state' && (r.gone
              ? <button style={btn} onClick={() => saveEdit({ name: r.name, suite: r.suite, hidden: true }, true)}>Undo</button>
              : <button style={btn} aria-label={`Mark ${r.name} as no longer there`} title="No longer there" onClick={() => saveEdit({ name: r.name, suite: r.suite, hidden: true })}>✕</button>)}
            {r.source === 'added' && <button style={btn} aria-label={`Remove ${r.name}`} title="Remove" onClick={() => saveEdit({ name: r.name, suite: r.suite, hidden: false }, true)}>✕</button>}
          </div>
          {open && r.people?.map(p => (
            <div key={p.id} style={{ display: 'flex', gap: 8, alignItems: 'center', padding: '5px 0 5px 46px', borderBottom: '1px solid var(--k-f3f4f6)' }}>
              <div style={{ flex: 1, minWidth: 0, fontSize: 12.5, color: 'var(--k-374151)' }}>
                {p.person || p.name}{p.type && <span style={{ color: 'var(--k-9ca3af)' }}> · {p.type}</span>}
              </div>
              {p.phone ? <a style={btn} href={`tel:${p.phone}`}>Call</a> : <span style={{ fontSize: 11.5, color: 'var(--k-9ca3af)' }}>No phone</span>}
            </div>
          ))}
          </React.Fragment>
          );
        })}
        {!showGone && present.length > SHORT && (
          <button style={{ ...btn, width: '100%', justifyContent: 'center', marginTop: 8 }} onClick={() => setShowAll(s => !s)}>
            {showAll ? 'Show fewer' : `Show all ${present.length}`}
          </button>
        )}
        {goneCount > 0 && (
          <button style={{ ...btn, border: 'none', padding: 0, color: 'var(--k-9ca3af)' }} onClick={() => setShowGone(s => !s)}>
            {showGone ? 'Hide' : 'Show'} {goneCount} marked as gone
          </button>
        )}
        {roster && (
          <>
            <form onSubmit={addByHand} style={{ display: 'flex', gap: 6, marginTop: 8 }}>
              <input style={{ ...input, width: 64 }} placeholder="Suite" aria-label="Suite" value={suite} onChange={e => setSuite(e.target.value)} />
              <input style={{ ...input, flex: 1 }} placeholder="Add a business" aria-label="Business name" value={name} onChange={e => setName(e.target.value)} />
              <button style={btn} type="submit">Add</button>
            </form>
            <div style={{ fontSize: 11.5, color: 'var(--k-9ca3af)', marginTop: 6, lineHeight: 1.45 }}>
              State list = Texas sales-tax permits. Offices and doctors are often missing, and a closed business can linger.
              {deviceOnly ? ' Your changes are saved on this device only for now.' : ''}
            </div>
          </>
        )}

        <div style={h}>In the Property DB · {building.records.length}</div>
        {building.records.map(p => (
          <div key={p.id} style={{ display: 'flex', gap: 6, alignItems: 'center', padding: '7px 0', borderBottom: '1px solid var(--k-f3f4f6)' }}>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--k-1a1a1a)' }}>{p.name || p.address}{p.suite ? ` · ${p.suite}` : ''}</div>
              <div style={{ fontSize: 12, color: 'var(--k-9ca3af)' }}>
                {[p.asset_type, p.available_sf || p.size_sf ? `${Number(p.available_sf || p.size_sf).toLocaleString()} SF` : '', priceOf(p)].filter(Boolean).join(' · ')}
              </div>
              {(p.listing_agent_name || p.listing_company) && <div style={{ fontSize: 12, color: 'var(--k-9ca3af)' }}>{[p.listing_agent_name, p.listing_company].filter(Boolean).join(' · ')}</div>}
            </div>
            <StarButton on={starred.has(p.id)} onToggle={() => onToggleStar(p.id)} size={isMobile ? 44 : 32} />
            {brokerPhone(p) && <a style={btn} href={`tel:${brokerPhone(p)}`}>Call</a>}
            <button style={btn} onClick={() => onOpen(p)}>Open</button>
          </div>
        ))}

        <div style={h}>Owner</div>
        {owner ? (
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <div style={{ flex: 1, fontSize: 13, color: 'var(--k-1a1a1a)', fontWeight: 600 }}>
              {owner.name}
              {appraised && <div style={{ fontSize: 12, fontWeight: 400, color: 'var(--k-9ca3af)' }}>County appraised {appraised}</div>}
            </div>
            {owner.phone && <a style={btn} href={`tel:${owner.phone}`}>Call owner</a>}
          </div>
        ) : <div style={{ fontSize: 13, color: 'var(--k-9ca3af)' }}>No owner on file for this record.</div>}
      </div>
    </div>
  );
}
