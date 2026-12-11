/**
 * Contrails booking tool — v3.
 *
 * Left rail holds every input (route OR flight-number mode, date, time,
 * aircraft, rebooking flexibility) behind a single "Assess contrails"
 * action that scores the flight and fetches the five least-warming real
 * alternatives in one pass. Right column: headline percentile, the
 * same-route aircraft comparison, a hover-linked great-circle map
 * (thick arc = your flight, thin solid arcs = alternatives), and
 * comparison cards showing deltas vs the selected flight (contrail
 * tonnes, duration parenthetical, stops, price).
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import ToolShell from '../_shell/ToolShell';
import bmSource from './gf-bookmarklet.js?raw';

// the Google Flights bookmarklet, packed into a javascript: URI at build time
const BM_COMPACT = bmSource
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/^\s*\/\/.*$/gm, '')
  .replace(/\n\s*/g, ' ')
  .trim();
const BM_HREF = `javascript:${encodeURIComponent(BM_COMPACT)}`;
// unencoded variant: valid as pasted-into-console code ("javascript:" parses
// as a label) and as a bookmark URL
const BM_CODE = `javascript:${BM_COMPACT}`;

type FlightLeg = {
  from: string; to: string; dep_local: string; carrier: string;
  aircraft: string; percentile: number; night?: number; t_co2e: number; kg_per_pax?: number;
  from_ll?: [number, number]; to_ll?: [number, number];
};

type ScoreResult = {
  origin: string;
  dest: string;
  dep_utc: string;
  aircraft: string;
  distance_km: number;
  night_score: number;
  percentile: number;
  flagged_top10: boolean;
  route_in_corpus: boolean;
  origin_ll?: [number, number];
  dest_ll?: [number, number];
  expected_co2e_t_per_flight: number;
  expected_co2e_kg_per_pax: number;
  pax_assumed?: number;
  est_duration_h?: number;
  aircraft_comparison?: { icao: string; share: number; percentile: number }[];
  reasons?: string[];
  error?: string;
};

type FlightOption = {
  legs: FlightLeg[]; n_stops: number; dep_local: string; arr_local?: string;
  duration?: string; airline?: string; airline_logo?: string;
  total_t_co2e: number; total_kg_per_pax: number; worst_leg_percentile: number;
  aircraft_estimated: boolean; price_usd: number; currency?: string; date?: string;
  itin_percentile?: number;
};

type RouteInfo = {
  known: boolean;
  n_flights: number;
  aircraft: { icao: string; share: number }[];
};

// [iata, city, name, country]
type AirportRow = [string, string, string, string];

const API = '/api/contrails';
// bump when the API response schema changes: busts stale CDN-cached responses
const SV = 'sv=10';

// A cold function instance takes several seconds to load the model and
// route tables, and the first requests after a deploy can come back as
// Vercel's plain-text 500/502/504 page. Retry those a few times with a
// growing wait; other statuses (503 = flight search not connected, 4xx)
// pass straight through.
async function apiFetch(url: string, tries = 4): Promise<Response> {
  for (let i = 0; ; i++) {
    try {
      const r = await fetch(url);
      if (![500, 502, 504].includes(r.status) || i >= tries - 1) return r;
    } catch (e) {
      if (i >= tries - 1) throw e;
    }
    await new Promise((res) => setTimeout(res, 1500 * (i + 1)));
  }
}

// Shareable links: the assessment is encoded in the query string, so a
// copied URL reproduces the exact flight for the recipient.
const QS = typeof window !== 'undefined'
  ? new URLSearchParams(window.location.search)
  : new URLSearchParams();
// Chrome Web Store listing (live as of 24 Aug 26)
const CWS_URL: string | null =
  'https://chromewebstore.google.com/detail/contrail-check-for-google/jgoiipmnojcdecidalejcadljdcjacgl';

function pctColor(p: number): string {
  if (p >= 90) return '#9E0142';
  if (p >= 75) return '#D53E4F';
  if (p >= 50) return '#FDAE61';
  if (p >= 25) return '#ABDDA4';
  return '#66C2A5';
}

// Percentile colors for TEXT, readable on the current background: the
// scale's darkest red vanishes on ink and its pale greens and orange on
// paper. Same shades as the Google Flights extension.
function pctText(p: number, dark: boolean): string {
  if (dark) {
    return p >= 90 ? '#ff8fa3' : p >= 75 ? '#f4757f' : p >= 50 ? '#f6a45c' : p >= 25 ? '#9fd9a2' : '#7ee0c0';
  }
  return p >= 90 ? '#9E0142' : p >= 75 ? '#D53E4F' : p >= 50 ? '#C2570F' : p >= 25 ? '#4f8f5c' : '#2c8767';
}

// Filled percentile chip: scale color behind, white or ink text on top,
// so it reads the same in light and dark mode.
function PctChip({ p, className = '' }: { p: number; className?: string }) {
  const bg = pctColor(p);
  const light = p < 75;
  return (
    <span
      className={`inline-block rounded-sm px-1.5 align-middle font-normal leading-tight ${className}`}
      style={{ background: bg, color: light ? '#1b1b22' : '#fff', paddingTop: 2, paddingBottom: 2, position: 'relative', top: -3 }}
    >
      {fmtPct(p)}
    </span>
  );
}

// Tracks the site theme (html[data-theme="dark"]), which can flip at runtime.
function useDarkTheme(): boolean {
  const [dark, setDark] = useState(false);
  useEffect(() => {
    const el = document.documentElement;
    const read = () => setDark(el.getAttribute('data-theme') === 'dark');
    read();
    const mo = new MutationObserver(read);
    mo.observe(el, { attributes: true, attributeFilter: ['data-theme'] });
    return () => mo.disconnect();
  }, []);
  return dark;
}

function durationMin(iso?: string): number | null {
  const m = iso?.match(/P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?/);
  if (!m) return null;
  return Number(m[1] ?? 0) * 1440 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0);
}

function fmtDelta(min: number, kind: 'dep' | 'dur'): string {
  const a = Math.abs(min);
  if (a < 15) return kind === 'dep' ? 'similar departure' : 'similar duration';
  const t = fmtMin(a);
  if (kind === 'dep') return `departs ${t} ${min < 0 ? 'earlier' : 'later'}`;
  return `${t} ${min < 0 ? 'shorter' : 'longer'}`;
}

// Round to the nearest 1% of the value (3 significant figures, but never
// finer than minStep): the model cannot support more precision than that.
function round1pct(x: number, minStep = 1): number {
  const a = Math.abs(x);
  if (a === 0) return 0;
  const step = Math.max(minStep, 10 ** (Math.floor(Math.log10(a)) - 2));
  return Number((Math.round(x / step) * step).toFixed(minStep < 1 ? 1 : 0));
}

function fmtKg(kg: number): string {
  return `${round1pct(kg).toLocaleString('en-US')} kg${kg < 0 ? ' (cooling)' : ''}`;
}

// Contrail-warming percentile as an ordinal: 86 -> "86th percentile"
function fmtPct(p: number): string {
  const q = Math.max(1, Math.min(99, Math.round(p)));
  const sfx = q % 100 >= 11 && q % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][q % 10] ?? 'th';
  return `${q}${sfx} percentile`;
}

function fmtMin(min: number): string {
  const h = Math.floor(Math.abs(min) / 60);
  const mm = Math.round(Math.abs(min) % 60);
  return h > 0 ? `${h}h${mm ? ` ${mm}m` : ''}` : `${mm}m`;
}

function rankMatches(q: string, airports: AirportRow[]): AirportRow[] {
  const u = q.trim().toUpperCase();
  if (u.length < 2) return [];
  const scored: [number, AirportRow][] = [];
  for (const row of airports) {
    const [iata, city, name] = row;
    let s = -1;
    if (iata === u) s = 0;
    else if (iata.startsWith(u)) s = 1;
    else if (city.toUpperCase().startsWith(u)) s = 2;
    else if (name.toUpperCase().startsWith(u)) s = 3;
    else if (city.toUpperCase().includes(u)) s = 4;
    if (s >= 0) scored.push([s, row]);
  }
  scored.sort((a, b) => a[0] - b[0] || a[1][1].localeCompare(b[1][1]));
  return scored.slice(0, 8).map(([, r]) => r);
}

function AirportInput({
  label,
  value,
  onSelect,
  airports,
}: {
  label: string;
  value: string;
  onSelect: (iata: string) => void;
  airports: AirportRow[];
}) {
  const [text, setText] = useState(value);
  const [open, setOpen] = useState(false);
  const [hi, setHi] = useState(0);
  const boxRef = useRef<HTMLDivElement>(null);
  const matches = useMemo(() => rankMatches(text, airports), [text, airports]);

  // external updates (flight-number resolution, mode switches) re-seed
  // the field; fires only when the derived value actually changes
  useEffect(() => {
    setText(value);
    setOpen(false);
  }, [value]);

  useEffect(() => {
    const close = (e: MouseEvent) => {
      if (boxRef.current && !boxRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, []);

  function choose(row: AirportRow) {
    onSelect(row[0]);
    setText(`${row[0]} — ${row[1]}`);
    setOpen(false);
  }

  return (
    <div ref={boxRef} className="relative flex flex-col gap-1 text-sm">
      <span className="font-mono text-[11px] uppercase tracking-wider opacity-60">{label}</span>
      <input
        className="rounded-sm border border-rule bg-paper px-2 py-1.5"
        value={text}
        placeholder="code or city"
        onChange={(e) => {
          setText(e.target.value);
          setOpen(true);
          setHi(0);
        }}
        onFocus={(e) => {
          e.target.select();
          setOpen(true);
        }}
        onKeyDown={(e) => {
          if (!open || matches.length === 0) return;
          if (e.key === 'ArrowDown') { e.preventDefault(); setHi((h) => Math.min(h + 1, matches.length - 1)); }
          if (e.key === 'ArrowUp') { e.preventDefault(); setHi((h) => Math.max(h - 1, 0)); }
          if (e.key === 'Enter') { e.preventDefault(); choose(matches[hi]); }
          if (e.key === 'Escape') setOpen(false);
        }}
      />
      {open && matches.length > 0 && (
        <ul className="absolute top-full z-20 mt-1 w-72 rounded-sm border border-rule bg-paper shadow-lg">
          {matches.map((m, i) => (
            <li
              key={m[0]}
              className={`cursor-pointer px-2 py-1.5 ${i === hi ? 'bg-paper-3' : ''}`}
              onMouseEnter={() => setHi(i)}
              onMouseDown={(e) => { e.preventDefault(); choose(m); }}
            >
              <span className="font-mono font-bold">{m[0]}</span>
              <span className="ml-2">{m[1]}</span>
              <span className="ml-2 text-xs opacity-60">{m[2]}, {m[3]}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

// Great-circle interpolation via 3D slerp; segments split at the
// antimeridian so Pacific routes draw cleanly.
function gcPoints(a: [number, number], b: [number, number], n = 72): [number, number][][] {
  const rad = Math.PI / 180;
  const v = (ll: [number, number]) => {
    const [lat, lon] = [ll[0] * rad, ll[1] * rad];
    return [Math.cos(lat) * Math.cos(lon), Math.cos(lat) * Math.sin(lon), Math.sin(lat)];
  };
  const va = v(a);
  const vb = v(b);
  const dot = Math.min(1, Math.max(-1, va[0] * vb[0] + va[1] * vb[1] + va[2] * vb[2]));
  const om = Math.acos(dot);
  const segs: [number, number][][] = [];
  let cur: [number, number][] = [];
  let prevLon: number | null = null;
  for (let i = 0; i <= n; i++) {
    const f = i / n;
    const s = Math.sin(om) || 1e-9;
    const w1 = Math.sin((1 - f) * om) / s;
    const w2 = Math.sin(f * om) / s;
    const x = w1 * va[0] + w2 * vb[0];
    const y = w1 * va[1] + w2 * vb[1];
    const z = w1 * va[2] + w2 * vb[2];
    const lat = Math.atan2(z, Math.hypot(x, y)) / rad;
    const lon = Math.atan2(y, x) / rad;
    if (prevLon !== null && Math.abs(lon - prevLon) > 180) {
      segs.push(cur);
      cur = [];
    }
    cur.push([lat, lon]);
    prevLon = lon;
  }
  segs.push(cur);
  return segs.filter((sg) => sg.length > 1);
}

function WorldIdle({ land }: { land: [number, number][][] | null }) {
  const W = 680;
  const H = 260;
  const px = (lon: number) => ((lon + 180) / 360) * W;
  const py = (lat: number) => ((78 - lat) / (78 + 60)) * H;
  return (
    <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label="World map" style={{ width: '100%', height: 'auto' }}>
      <rect x={0} y={0} width={W} height={H} fill="var(--paper-2, #f6f6f2)" />
      {land && land.map((poly, i) => (
        <path
          key={i}
          d={poly.map(([lon, lat], j) => `${j ? 'L' : 'M'}${px(lon).toFixed(1)},${py(lat).toFixed(1)}`).join(' ')}
          fill="var(--paper-3, #eaeae2)"
          stroke="var(--rule, #d8d8ce)"
          strokeWidth={0.5}
        />
      ))}
    </svg>
  );
}

type ArcPart = { segs: [number, number][][]; bow: number };
type MapArc = { key: string; parts: ArcPart[]; segs: [number, number][][]; color: string; width: number };

function FlightMap({
  main,
  mainColor,
  alts,
  land,
  hoverKey,
  onHover,
  labels,
}: {
  main: { from: [number, number]; to: [number, number]; codes: [string, string] };
  mainColor: string;
  alts: { key: string; legs: FlightLeg[]; color: string }[];
  land: [number, number][][] | null;
  hoverKey: string | null;
  onHover: (k: string | null) => void;
  labels: Record<string, { top: string; sub: string }>;
}) {
  const arcs: MapArc[] = [];
  const vias: { key: string; ll: [number, number]; code: string; color: string }[] = [];
  // Same-route arcs would overlay exactly; give duplicates a small
  // screen-space bow (alternating sides, growing per duplicate) so each
  // remains individually hoverable. The selected flight keeps the true
  // great circle.
  const seen = new Map<string, number>();
  const bowFor = (from: string, to: string) => {
    const k = from < to ? `${from}>${to}` : `${to}>${from}`;
    const c = seen.get(k) ?? 0;
    seen.set(k, c + 1);
    return c === 0 ? 0 : (c % 2 ? 1 : -1) * Math.ceil(c / 2) * 8;
  };
  bowFor(main.codes[0], main.codes[1]);          // main claims the true arc
  for (const alt of alts) {
    const parts: ArcPart[] = [];
    for (const [li, l] of alt.legs.entries()) {
      if (l.from_ll && l.to_ll) {
        parts.push({ segs: gcPoints(l.from_ll, l.to_ll), bow: bowFor(l.from, l.to) });
      }
      if (li > 0 && l.from_ll) vias.push({ key: alt.key, ll: l.from_ll, code: l.from, color: alt.color });
    }
    if (parts.length) {
      arcs.push({ key: alt.key, parts, segs: parts.flatMap((pp) => pp.segs), color: alt.color, width: 1.2 });
    }
  }
  arcs.push({ key: 'main', parts: [{ segs: gcPoints(main.from, main.to), bow: 0 }],
              segs: gcPoints(main.from, main.to), color: mainColor, width: 4.2 });

  const pts = arcs.flatMap((a) => a.segs.flat());
  let latMin = Math.min(...pts.map((p) => p[0])) - 5;
  let latMax = Math.max(...pts.map((p) => p[0])) + 5;
  let lonMin = Math.min(...pts.map((p) => p[1])) - 5;
  let lonMax = Math.max(...pts.map((p) => p[1])) + 5;
  latMin = Math.max(-85, latMin); latMax = Math.min(88, latMax);
  // Fixed, thin canvas: instead of letting tall routes grow the map,
  // widen whichever window dimension is short so the aspect always fits.
  const W = 680;
  const H = 240;
  const cosc = Math.cos((((latMin + latMax) / 2) * Math.PI) / 180) || 1;
  const targetLatPerLon = (H / W) * cosc;
  const latR = latMax - latMin;
  const lonR = lonMax - lonMin;
  if (latR / lonR > targetLatPerLon) {
    const need = latR / targetLatPerLon;
    const cx0 = (lonMin + lonMax) / 2;
    lonMin = cx0 - need / 2; lonMax = cx0 + need / 2;
  } else {
    const need = lonR * targetLatPerLon;
    let cy0 = (latMin + latMax) / 2;
    cy0 = Math.min(Math.max(cy0, -85 + need / 2), 88 - need / 2);
    latMin = cy0 - need / 2; latMax = cy0 + need / 2;
  }
  const px = (lon: number) => ((lon - lonMin) / (lonMax - lonMin)) * W;
  const py = (lat: number) => ((latMax - lat) / (latMax - latMin)) * H;
  const path = (sg: [number, number][]) => sg.map((p, i) => `${i ? 'L' : 'M'}${px(p[1]).toFixed(1)},${py(p[0]).toFixed(1)}`).join(' ');
  const bowPts = (sg: [number, number][], bow: number): [number, number][] => {
    const pts2: [number, number][] = sg.map((p) => [px(p[1]), py(p[0])]);
    if (!bow || pts2.length < 3) return pts2;
    const n = pts2.length;
    const out: [number, number][] = [];
    for (let i = 0; i < n; i++) {
      const a = pts2[Math.max(0, i - 1)];
      const b = pts2[Math.min(n - 1, i + 1)];
      const dx = b[0] - a[0];
      const dy = b[1] - a[1];
      const L = Math.hypot(dx, dy) || 1;
      const o = bow * Math.sin((Math.PI * i) / (n - 1));
      out.push([pts2[i][0] - (dy / L) * o, pts2[i][1] + (dx / L) * o]);
    }
    return out;
  };
  const toPath = (pts2: [number, number][]) =>
    pts2.map((pt, i) => `${i ? 'L' : 'M'}${pt[0].toFixed(1)},${pt[1].toFixed(1)}`).join(' ');
  // screen-space geometry of every drawn arc, for nearest-arc picking:
  // per-path hit strokes occlude each other on tightly bowed duplicates,
  // so hovering resolves to whichever arc is truly closest to the pointer
  const hitSegs: { key: string; pts: [number, number][] }[] = [];
  for (const a of arcs) {
    for (const part of a.parts) {
      for (const sg of part.segs) hitSegs.push({ key: a.key, pts: bowPts(sg, part.bow) });
    }
  }
  const svgRef = useRef<SVGSVGElement>(null);
  // The drawing is W units wide but stretched to the column, so text in
  // drawing units grows with the screen. fs(px) converts a screen size in
  // CSS pixels to drawing units for the current rendered width.
  const [unitsPerPx, setUnitsPerPx] = useState(1);
  useEffect(() => {
    const el = svgRef.current;
    if (!el) return;
    const update = () => { const w = el.getBoundingClientRect().width; if (w > 0) setUnitsPerPx(W / w); };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const fs = (px: number) => px * unitsPerPx;
  const pick = (e: React.MouseEvent): string | null => {
    const svg = svgRef.current;
    if (!svg) return null;
    const r = svg.getBoundingClientRect();
    const x = ((e.clientX - r.left) * W) / r.width;
    const y = ((e.clientY - r.top) * H) / r.height;
    const thr = (16 * W) / r.width;
    let best: string | null = null;
    let bd = thr * thr;
    for (const seg of hitSegs) {
      for (const pt of seg.pts) {
        const dx = pt[0] - x;
        const dy = pt[1] - y;
        const d2 = dx * dx + dy * dy;
        if (d2 < bd) { bd = d2; best = seg.key; }
      }
    }
    return best;
  };

  return (
    <svg
      ref={svgRef}
      viewBox={`0 0 ${W} ${H}`}
      role="img"
      aria-label={`Route map ${main.codes[0]} to ${main.codes[1]}`}
      style={{ width: '100%', height: 'auto', cursor: hoverKey ? 'pointer' : 'default' }}
      onMouseMove={(e) => { const k = pick(e); if (k !== hoverKey) onHover(k); }}
      onMouseLeave={() => onHover(null)}
      onClick={(e) => { const k = pick(e); onHover(k === hoverKey ? null : k); }}
    >
      <rect x={0} y={0} width={W} height={H} fill="var(--paper-2, #f6f6f2)" />
      {land && land.map((poly, i) => (
        <path key={i} d={path(poly.map(([x, y]) => [y, x] as [number, number]))} fill="var(--paper-3, #eaeae2)" stroke="var(--rule, #d8d8ce)" strokeWidth={0.5} />
      ))}
      {arcs.map((a) =>
        a.parts.flatMap((part, pi) =>
          part.segs.map((sg, j) => {
            const hovered = hoverKey === a.key;
            const dimmed = hoverKey !== null && !hovered;
            const d = toPath(bowPts(sg, part.bow));
            return (
              <path
                key={`${a.key}-${pi}-${j}`}
                d={d}
                fill="none"
                stroke={a.color}
                strokeWidth={hovered ? a.width + 1.8 : a.width}
                strokeLinecap="round"
                opacity={dimmed ? 0.35 : 1}
                pointerEvents="none"
              />
            );
          }),
        ),
      )}
      {vias.map((v, i) => {
        const hovered = hoverKey === v.key;
        const dimmed = hoverKey !== null && !hovered;
        return (
          <g key={`via-${i}`} pointerEvents="none" opacity={dimmed ? 0.35 : 1}>
            <circle cx={px(v.ll[1])} cy={py(v.ll[0])} r={hovered ? 4.5 : 3.5} fill={v.color} stroke="var(--paper, #fff)" strokeWidth={1} />
            {hovered && (
              <text x={px(v.ll[1])} y={py(v.ll[0]) - fs(7)} textAnchor="middle" fontSize={fs(10)} fontFamily="var(--font-mono, monospace)" fill="currentColor">
                {v.code}
              </text>
            )}
          </g>
        );
      })}

      {(() => {
        // percentile color bar, bottom-left
        const segsBar = [
          { c: '#66C2A5', from: 0, to: 25 },
          { c: '#ABDDA4', from: 25, to: 50 },
          { c: '#FDAE61', from: 50, to: 75 },
          { c: '#D53E4F', from: 75, to: 90 },
          { c: '#9E0142', from: 90, to: 100 },
        ];
        const bw = fs(170);
        const bx0 = (W - bw) / 2;
        const by0 = H - fs(30);
        return (
          <g pointerEvents="none">
            <rect x={bx0 - fs(8)} y={by0 - fs(17)} width={bw + fs(16)} height={fs(42)} rx={fs(3)} fill="var(--paper, #fff)" opacity={0.82} />
            <text x={bx0} y={by0 - fs(5)} fontSize={fs(9.5)} fontFamily="var(--font-mono, monospace)" fill="currentColor" opacity={0.7}>
              WARMING PERCENTILE
            </text>
            {segsBar.map((sb) => (
              <rect key={sb.c} x={bx0 + (sb.from / 100) * bw} y={by0} width={((sb.to - sb.from) / 100) * bw} height={fs(7)} fill={sb.c} />
            ))}
            {[0, 25, 50, 75, 90, 100].map((t) => (
              <text key={t} x={bx0 + (t / 100) * bw} y={by0 + fs(17)} textAnchor="middle" fontSize={fs(9.5)} fontFamily="var(--font-mono, monospace)" fill="currentColor" opacity={0.7}>
                {t}
              </text>
            ))}
          </g>
        );
      })()}
      {[{ ll: main.from, code: main.codes[0] }, { ll: main.to, code: main.codes[1] }].map((e) => (
        <g key={e.code}>
          <circle cx={px(e.ll[1])} cy={py(e.ll[0])} r={fs(4)} fill="currentColor" />
          <text x={px(e.ll[1])} y={py(e.ll[0]) - fs(8)} textAnchor="middle" fontSize={fs(11)} fontFamily="var(--font-mono, monospace)" fill="currentColor" fontWeight={700}>
            {e.code}
          </text>
        </g>
      ))}
      {(() => {
        // hover chip pinned to the hovered arc's midpoint: flight facts
        // on the first line, plain-language city chain on the second
        const a = arcs.find((x) => x.key === hoverKey);
        const label = hoverKey ? labels[hoverKey] : undefined;
        if (!a || !label) return null;
        const all = a.segs.flat();
        const mid = all[Math.floor(all.length / 2)];
        const cx = px(mid[1]);
        const cy = py(mid[0]);
        // sizes in screen px via fs(); mono glyphs are ~0.6 em wide
        const w = fs(Math.max(label.top.length * 11, label.sub.length * 10) * 0.6 + 16);
        const hgt = fs(36);
        const bx = Math.min(Math.max(cx - w / 2, 4), W - w - 4);
        const by = cy > hgt + fs(16) ? cy - hgt - fs(10) : cy + fs(14);
        return (
          <g pointerEvents="none">
            <circle cx={cx} cy={cy} r={fs(4)} fill={a.color} stroke="var(--paper, #fff)" strokeWidth={fs(1.5)} />
            <rect x={bx} y={by} width={w} height={hgt} rx={fs(3)} fill="var(--paper, #fff)" stroke={a.color} strokeWidth={fs(1)} />
            <text x={bx + fs(8)} y={by + fs(15)} fontSize={fs(11)} fontFamily="var(--font-mono, monospace)" fill="currentColor">
              {label.top}
            </text>
            <text x={bx + fs(8)} y={by + fs(29)} fontSize={fs(10)} fontFamily="var(--font-mono, monospace)" fill="currentColor" opacity={0.75}>
              {label.sub}
            </text>
          </g>
        );
      })()}
    </svg>
  );
}

// eyebrow and title come from the Tools sheet row (via contrails.astro) so
// sheet edits reach the tool page; the literals are fallbacks
export default function ContrailsTool({ eyebrow = 'Interactive model', title = 'Predicting contrails at booking' }: { eyebrow?: string | null; title?: string | null } = {}) {
  const dark = useDarkTheme();
  const [mode, setMode] = useState<'route' | 'flightno'>(
    QS.get('o') && !QS.get('fn') ? 'route' : 'flightno');
  const [flightNo, setFlightNo] = useState(QS.get('fn') ?? 'UA 901');
  const [origin, setOrigin] = useState(QS.get('o') ?? 'SFO');
  const [dest, setDest] = useState(QS.get('d') ?? 'LHR');
  const [date, setDate] = useState(() => {
    const q = QS.get('date');
    if (q && /^\d{4}-\d{2}-\d{2}$/.test(q)) return q;
    const d = new Date(Date.now() + 30 * 86400e3);
    return d.toISOString().slice(0, 10);
  });
  const [time, setTime] = useState(QS.get('t') ?? '21:30');
  const [aircraft, setAircraft] = useState(QS.get('ac') ?? 'B789');
  const [flexH, setFlexH] = useState(QS.get('flex') ?? '24');
  const [globalTypes, setGlobalTypes] = useState<string[]>([]);
  const [airports, setAirports] = useState<AirportRow[]>([]);
  const [land, setLand] = useState<[number, number][][] | null>(null);
  const [route, setRoute] = useState<RouteInfo | null>(null);
  const [resolvedLabel, setResolvedLabel] = useState<string | null>(null);
  const [result, setResult] = useState<ScoreResult | null>(null);
  const [flights, setFlights] = useState<FlightOption[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [flightsNote, setFlightsNote] = useState<string | null>(null);
  const [altsBusy, setAltsBusy] = useState(false);
  const [sortMode, setSortMode] = useState<'warming' | 'value' | 'time'>('warming');
  const [nonstopOnly, setNonstopOnly] = useState(QS.get('ns') ? QS.get('ns') === '1' : true);
  const [origMatch, setOrigMatch] = useState<FlightOption | null>(null);
  const [fnNeedsRoute, setFnNeedsRoute] = useState(false);
  const urlAcRef = useRef(Boolean(QS.get('ac')));
  const [fetchedFlex, setFetchedFlex] = useState(0); // widest window already fetched
  const [hoverKey, setHoverKey] = useState<string | null>(null);
  // Mobile controls drawer (chrome lives in ToolShell); closes itself
  // whenever an assessment kicks off so the results are visible.
  const [panelOpen, setPanelOpen] = useState(false);

  useEffect(() => {
    apiFetch(`${API}?meta=1&${SV}`)
      .then((r) => r.json())
      .then((m) => setGlobalTypes((m.aircraft ?? []).map((a: { icao: string }) => a.icao)))
      .catch(() => setGlobalTypes(['B738', 'A320', 'B789', 'A359', 'B77W']));
    fetch('/tools/contrails/airports.json')
      .then((r) => r.json())
      .then(setAirports)
      .catch(() => setAirports([]));
    fetch('/tools/world-land.json')
      .then((r) => r.json())
      .then(setLand)
      .catch(() => setLand(null));
  }, []);

  // Route metadata: preselect the most common aircraft for the pair
  useEffect(() => {
    if (mode !== 'route' || origin.length !== 3 || dest.length !== 3 || origin === dest) {
      setRoute(null);
      return;
    }
    let stale = false;
    apiFetch(`${API}?route=1&origin=${origin}&dest=${dest}&${SV}`)
      .then((r) => r.json())
      .then((info: RouteInfo) => {
        if (stale) return;
        setRoute(info);
        if (info.known && info.aircraft.length > 0 && !urlAcRef.current) {
          setAircraft(info.aircraft[0].icao);
        }
        urlAcRef.current = false;
      })
      .catch(() => setRoute(null));
    return () => {
      stale = true;
    };
  }, [origin, dest, mode]);

  const cityLookup = useMemo(() => {
    const m = new Map(airports.map((a) => [a[0], a[1]]));
    return (code: string) => m.get(code) ?? '';
  }, [airports]);

  const routeTypes = useMemo(
    () => new Map((route?.aircraft ?? []).map((a) => [a.icao, a.share])),
    [route],
  );
  const aircraftOptions = useMemo(() => {
    const onRoute = route?.known ? [...routeTypes.keys()] : [];
    const rest = globalTypes.filter((t) => !routeTypes.has(t));
    return { onRoute, rest };
  }, [route, routeTypes, globalTypes]);

  // effective rebooking window in hours (blank input means the API default)
  function effFlex(): number {
    const n = Number(flexH);
    return n > 0 ? Math.min(n, 72) : 24;
  }

  async function fetchFlights(o: string, d: string, t: string, flex: number) {
    setAltsBusy(true);
    try {
        // pad the fetch by an hour: the pool filter recenters the exact
        // window on the matched bookable departure, which can sit a few
        // minutes off the schedule time this search is centered on
        const fr = await apiFetch(`${API}?flights=1&origin=${o}&dest=${d}&date=${date}&flex_h=${Math.min(flex + 1, 72)}&time=${t}&${SV}`);
        if (fr.status === 503) setFlightsNote('Flight search not yet connected for this deployment.');
        else {
          const fb = await fr.json();
          if (fr.ok && !fb.error) {
            const list: FlightOption[] = fb.flights ?? [];
            // guess which bookable itinerary IS the user's flight:
            // nonstop, same pair, departure within 100 min of selection.
            // In flight-number mode, an offer marketed by the entered
            // carrier beats a closer departure on another carrier — the
            // same physical flight is often listed under a codeshare.
            const wantCarrier =
              mode === 'flightno' ? flightNo.trim().toUpperCase().replace(/\s+/g, '').slice(0, 2) : null;
            const selMin = Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
            let best: FlightOption | null = null;
            let bestScore = Infinity;
            for (const f of list) {
              if (f.n_stops !== 0 || f.legs[0].from !== o || f.legs[0].to !== d) continue;
              if ((f.date ?? f.dep_local.slice(0, 10)) !== date) continue;
              const m = Number(f.dep_local.slice(11, 13)) * 60 + Number(f.dep_local.slice(14, 16));
              const gap = Math.abs(m - selMin);
              if (gap > 100) continue;
              const score = gap + (wantCarrier && !f.legs[0].carrier.startsWith(wantCarrier) ? 10000 : 0);
              if (score < bestScore) { bestScore = score; best = f; }
            }
            setOrigMatch(best);
            setFetchedFlex(flex);
            setFlights(best ? list.filter((f) => f !== best) : list);
          } else setFlightsNote('Flight search failed.');
        }
    } finally {
      setAltsBusy(false);
    }
  }

  async function assess() {
    setBusy(true);
    setError(null);
    setFlights(null);
    setFlightsNote(null);
    setResolvedLabel(null);
    setOrigMatch(null);
    setHoverKey(null);
    setPanelOpen(false);
    try {
      let o = origin, d = dest, t = time, ac = aircraft;
      if (mode === 'flightno') {
        const fnClean = flightNo.toUpperCase().replace(/\s/g, '');
        const rr = await apiFetch(`${API}?flightno=${encodeURIComponent(flightNo)}&${SV}`);
        const rb = await rr.json();
        if (rb.found) {
          o = rb.origin; d = rb.dest; t = rb.time_local;
          if (rb.aircraft) ac = rb.aircraft;
          setOrigin(o); setDest(d); setTime(t); if (rb.aircraft) setAircraft(rb.aircraft);
          setResolvedLabel(`${fnClean} · typical schedule from ${rb.n_observed} observed flights`);
          setFnNeedsRoute(false);
        } else {
          // numbers missing from the 2025 table: look the
          // flight up in live inventory on the selected route/date
          const lr = await apiFetch(`${API}?resolve_live=1&fn=${encodeURIComponent(fnClean)}&origin=${origin}&dest=${dest}&date=${date}&${SV}`);
          const lb = await lr.json();
          if (lb.found) {
            o = lb.origin; d = lb.dest; t = lb.time_local;
            if (lb.aircraft) ac = lb.aircraft;
            setOrigin(o); setDest(d); setTime(t); if (lb.aircraft) setAircraft(lb.aircraft);
            setResolvedLabel(`${fnClean} · live schedule (not in our 2025 database${lb.aircraft ? '' : '; aircraft assumed'})`);
            setFnNeedsRoute(false);
          } else {
            setFnNeedsRoute(true);
            throw new Error(`${fnClean} isn't in our 2025 schedules or in live inventory for ${origin}→${dest} on ${date}. Set its route below and Assess again.`);
          }
        }
      }
      const q = new URLSearchParams({ origin: o, dest: d, date, time: t, aircraft: ac });
      const r = await apiFetch(`${API}?${q}&${SV}`);
      const body: ScoreResult = await r.json();
      if (!r.ok || body.error) throw new Error(body.error ?? `HTTP ${r.status}`);
      setResult(body);
      setBusy(false);
      // keep the address bar shareable: encode what was just assessed
      try {
        const share = new URLSearchParams();
        if (mode === 'flightno') share.set('fn', flightNo.trim().toUpperCase().replace(/\s+/g, ' '));
        else { share.set('o', o); share.set('d', d); share.set('t', t); share.set('ac', ac); }
        share.set('date', date);
        share.set('flex', String(effFlex()));
        share.set('ns', nonstopOnly ? '1' : '0');
        window.history.replaceState(null, '', `${window.location.pathname}?${share}`);
      } catch { /* non-browser context */ }
      // alternatives in the same action (slower — separate indicator)
      await fetchFlights(o, d, t, effFlex());
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setResult(null);
      setBusy(false);
    }
  }

  // Assess the default flight on load so the map opens populated
  const bootRef = useRef(false);
  useEffect(() => {
    if (bootRef.current) return;
    bootRef.current = true;
    void assess();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!result || fetchedFlex === 0) return;
    if (effFlex() <= fetchedFlex) return;
    const id = setTimeout(() => void fetchFlights(result.origin, result.dest, time, effFlex()), 700);
    return () => clearTimeout(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [flexH]);

  const origPrice = origMatch && origMatch.price_usd > 0 ? origMatch.price_usd : null;
  const estMin = result?.est_duration_h ? result.est_duration_h * 60 : null;
  const baselineMin = (origMatch && durationMin(origMatch.duration)) ?? estMin;
  // value sort needs a real fare for the user's own flight
  useEffect(() => {
    if (sortMode === 'value' && origPrice === null) setSortMode('warming');
  }, [sortMode, origPrice]);
  const pool = useMemo(() => {
    // dep_local strings are naive origin-local; parsing both sides in the
    // browser tz keeps the difference correct. Center on the matched
    // bookable departure (what the cards' earlier/later labels measure
    // against) so no alternative can show a delta beyond the window.
    const base = new Date(origMatch ? origMatch.dep_local : `${date}T${time}`).getTime();
    const win = effFlex() * 3600e3;
    return (flights ?? [])
      .filter((f) => !nonstopOnly || f.n_stops === 0)
      .filter((f) => !Number.isFinite(base) || Math.abs(new Date(f.dep_local).getTime() - base) <= win);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [flights, nonstopOnly, flexH, date, time, origMatch]);
  // Only genuinely lower-warming options count as alternatives.
  // Two guards against spurious precision: (1) the improvement must
  // exceed the model's noise scale (20 kg or 10% of the flight's own
  // magnitude); (2) a nonstop on the same aircraft at the same clock
  // time differs from yours only in day-of-year — a smooth annual
  // harmonic the model cannot resolve day-to-day — so any predicted
  // difference there is tree noise, not signal.
  const betterPool = useMemo(() => {
    if (!result) return [];
    const yours = result.expected_co2e_kg_per_pax;
    const floor = Math.max(20, 0.1 * Math.abs(yours));
    const selMin = Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));
    return pool.filter((f) => {
      if (yours - f.total_kg_per_pax < floor) return false;
      if (f.n_stops === 0 && f.legs[0].aircraft === result.aircraft) {
        const m = Number(f.dep_local.slice(11, 13)) * 60 + Number(f.dep_local.slice(14, 16));
        const clockDiff = Math.min(Math.abs(m - selMin), 1440 - Math.abs(m - selMin));
        if (clockDiff < 45) return false;
      }
      return true;
    });
  }, [pool, result, time]);
  const poolMinKg = useMemo(
    () => (pool.length ? Math.min(...pool.map((f) => f.total_kg_per_pax)) : Infinity),
    [pool],
  );

  const topAlts = useMemo(() => {
    const list = [...betterPool];
    if (result && sortMode === 'value' && origPrice !== null) {
      const value = (f: FlightOption) => {
        const avoided = result.expected_co2e_kg_per_pax - f.total_kg_per_pax;
        if (avoided <= 0 || f.price_usd <= 0) return -Infinity;
        return avoided / Math.max(f.price_usd - origPrice, 1);
      };
      list.sort((a, b) => value(b) - value(a));
    } else if (result && sortMode === 'time' && baselineMin !== null) {
      const value = (f: FlightOption) => {
        const avoided = result.expected_co2e_kg_per_pax - f.total_kg_per_pax;
        const dm = durationMin(f.duration);
        if (avoided <= 0 || dm === null) return -Infinity;
        return avoided / Math.max((dm - baselineMin) / 60, 0.1);
      };
      list.sort((a, b) => value(b) - value(a));
    }
    return list.slice(0, 5);
  }, [betterPool, sortMode, result, origPrice, baselineMin]);
  const cityOf = useMemo(() => {
    const m = new Map<string, string>();
    for (const [iata, city] of airports) m.set(iata, city);
    return (code: string) => m.get(code) ?? code;
  }, [airports]);
  const mapLabels: Record<string, { top: string; sub: string }> = useMemo(() => {
    const out: Record<string, { top: string; sub: string }> = {};
    if (result) {
      out.main = {
        top: `Your flight · ${fmtPct(result.percentile)}`,
        sub: `${cityOf(result.origin)} → ${cityOf(result.dest)}`,
      };
    }
    topAlts.forEach((f, i) => {
      const chain = [f.legs[0].from, ...f.legs.map((l) => l.to)];
      out[`alt${i}`] = {
        top: `${f.legs.map((l) => l.carrier).join('·')} · ${fmtPct(f.itin_percentile ?? f.worst_leg_percentile)}${f.price_usd > 0 ? ` · $${f.price_usd.toFixed(0)}` : ''}`,
        sub: chain.map(cityOf).join(' → '),
      };
    });
    return out;
  }, [topAlts, result, cityOf]);

  return (
    <ToolShell
      eyebrow={eyebrow ?? 'Interactive model'}
      title={title ?? 'Predicting contrails at booking'}
      summary="Predicts a flight's contrail climate impact from schedule information alone, and finds lower-warming bookable alternatives."
      mainScroll
      drawerOpen={panelOpen}
      onDrawerOpenChange={setPanelOpen}
      rail={
        <>
        <div className="flex gap-1 font-mono text-[11px] uppercase tracking-wider">
          {(['flightno', 'route'] as const).map((m) => (
            <button
              key={m}
              type="button"
              onClick={() => setMode(m)}
              className={`rounded-sm border px-2 py-1 ${mode === m ? 'border-rule-strong bg-paper-3 font-bold' : 'border-rule opacity-60'}`}
            >
              {m === 'route' ? 'Route' : 'Flight #'}
            </button>
          ))}
        </div>

        {mode === 'flightno' && (
          <label className="flex flex-col gap-1 text-sm">
            <span className="font-mono text-[11px] uppercase tracking-wider opacity-60">Flight number</span>
            <input
              className="rounded-sm border border-rule bg-paper px-2 py-1.5 font-mono uppercase"
              value={flightNo}
              placeholder="UA 875"
              onChange={(e) => setFlightNo(e.target.value)}
            />
            <span className="text-[11px] italic opacity-60">Route, time and aircraft filled from 2025 schedules.</span>
          </label>
        )}
        {mode === 'flightno' && fnNeedsRoute && (
          <>
            <p className="text-[11px] italic opacity-70">
              Newer flight number — tell us its route and we’ll find it in
              live schedules:
            </p>
            <AirportInput label="From" value={`${origin} — ${cityLookup(origin)}`} onSelect={setOrigin} airports={airports} />
            <AirportInput label="To" value={`${dest} — ${cityLookup(dest)}`} onSelect={setDest} airports={airports} />
          </>
        )}
        {mode === 'route' && (
          <>
            <AirportInput label="From" value={`${origin} — ${cityLookup(origin)}`} onSelect={setOrigin} airports={airports} />
            <AirportInput label="To" value={`${dest} — ${cityLookup(dest)}`} onSelect={setDest} airports={airports} />
          </>
        )}

        <label className="flex flex-col gap-1 text-sm">
          <span className="font-mono text-[11px] uppercase tracking-wider opacity-60">Date</span>
          <input type="date" className="rounded-sm border border-rule bg-paper px-2 py-1.5" value={date} onChange={(e) => setDate(e.target.value)} />
        </label>

        {mode === 'route' && (
          <>
            <label className="flex flex-col gap-1 text-sm">
              <span className="font-mono text-[11px] uppercase tracking-wider opacity-60">Local departure</span>
              <input type="time" className="rounded-sm border border-rule bg-paper px-2 py-1.5" value={time} onChange={(e) => setTime(e.target.value)} />
            </label>
            <label className="flex flex-col gap-1 text-sm">
              <span className="font-mono text-[11px] uppercase tracking-wider opacity-60">Aircraft</span>
              <select className="rounded-sm border border-rule bg-paper px-2 py-1.5" value={aircraft} onChange={(e) => setAircraft(e.target.value)}>
                {aircraftOptions.onRoute.length > 0 && (
                  <optgroup label="Flown on this route">
                    {aircraftOptions.onRoute.map((t) => (
                      <option key={t} value={t}>
                        {t} ({Math.round((routeTypes.get(t) ?? 0) * 100)}%)
                      </option>
                    ))}
                  </optgroup>
                )}
                <optgroup label={aircraftOptions.onRoute.length > 0 ? 'Not seen on this route' : 'Common types'}>
                  {aircraftOptions.rest.map((t) => (
                    <option key={t} value={t} disabled={aircraftOptions.onRoute.length > 0}>
                      {t}
                    </option>
                  ))}
                </optgroup>
              </select>
            </label>
          </>
        )}

        <label className="flex items-baseline gap-1 text-sm">
          <span className="font-mono text-[11px] uppercase tracking-wider opacity-60">Flexibility ±</span>
          <input
            type="number"
            min={1}
            max={72}
            value={flexH}
            onChange={(e) => setFlexH(e.target.value)}
            className="w-16 rounded-sm border border-rule bg-paper px-1.5 py-1"
          />
          <span className="text-xs opacity-60">hours</span>
        </label>
        <label className="flex items-center gap-2 text-xs">
          <input
            type="checkbox"
            checked={nonstopOnly}
            onChange={(e) => setNonstopOnly(e.target.checked)}
            className="h-3.5 w-3.5 accent-[var(--cardinal,#8C1515)]"
          />
          <span>Nonstop alternatives only</span>
        </label>

        <button
          type="button"
          onClick={() => void assess()}
          disabled={busy || (mode === 'flightno' && flightNo.trim().length < 3)}
          className="mt-1 rounded-sm border border-rule-strong bg-paper-3 px-4 py-2 text-sm font-bold hover:border-ink disabled:opacity-50"
        >
          {busy ? 'Assessing…' : 'Assess contrails'}
        </button>

        {route && !route.known && mode === 'route' && origin !== dest && (
          <p className="text-xs opacity-70">
            No direct flights between {origin} and {dest} in our 2024–2025
            database — the estimate treats this as a hypothetical nonstop.
          </p>
        )}
        {error && <p className="font-mono text-xs text-cardinal">{error}</p>}

        <div className="mt-3 border-t border-rule pt-3">
          <p className="font-mono text-[11px] uppercase tracking-wider opacity-60">Companion paper</p>
          <p className="mt-1 text-xs italic leading-snug opacity-70">
            Davis, Whiteson, Bonnemaizon, Caldeira, Teoh &amp; Shapiro,{' '}
            <a
              href="https://www.researchsquare.com/article/rs-11285103/v1"
              target="_blank"
              rel="noopener noreferrer"
              className="underline decoration-rule underline-offset-2 hover:decoration-ink"
            >
              “Flyers can identify the most-warming flights when booking”
            </a>{' '}
            (in review).
          </p>
          <div className="mt-2 flex flex-col gap-2">
            <a
              href="https://github.com/Sustainable-Solutions-Lab/predicting-contrails"
              target="_blank"
              rel="noopener noreferrer"
              className="text-ink-2 hover:text-ink border-b-0 no-rule inline-flex items-center"
              style={{ gap: 6, fontSize: 11 }}
            >
              <svg viewBox="0 0 16 16" width={13} height={13} fill="currentColor" aria-hidden="true" style={{ flexShrink: 0 }}>
                <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z" />
              </svg>
              <span className="font-mono">predicting-contrails ↗</span>
            </a>
            <a
              href="https://doi.org/10.5281/zenodo.23194382"
              target="_blank"
              rel="noopener noreferrer"
              className="text-ink-2 hover:text-ink border-b-0 no-rule inline-flex items-center"
              style={{ gap: 6, fontSize: 11 }}
            >
              <svg viewBox="0 0 24 24" width={13} height={13} fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ flexShrink: 0 }}>
                <ellipse cx="12" cy="5" rx="9" ry="3" />
                <path d="M3 5v14a9 3 0 0 0 18 0V5" />
                <path d="M3 12a9 3 0 0 0 18 0" />
              </svg>
              <span className="font-mono">10.5281/zenodo.23194382 ↗</span>
            </a>
          </div>
        </div>

        <div className="mt-3 border-t border-rule pt-3">
          <p className="font-mono text-[11px] uppercase tracking-wider opacity-60">
            Browser extension
          </p>
          <p className="mt-1 text-xs leading-snug opacity-80">
            See contrail-warming predictions beside every Google Flights
            result, automatically.
          </p>
          <p className="mt-2">
            {CWS_URL ? (
              <a
                href={CWS_URL}
                target="_blank"
                rel="noopener"
                className="rounded-sm border border-rule-strong bg-paper-3 px-3 py-1.5 text-sm font-bold no-underline"
              >
                Get it for Chrome · Arc · Edge
              </a>
            ) : (
              <a
                href="/tools/contrails/gf-contrails-extension.zip"
                className="rounded-sm border border-rule-strong bg-paper-3 px-3 py-1.5 text-sm font-bold no-underline"
                download
              >
                Download extension (zip)
              </a>
            )}
          </p>
          {!CWS_URL && (
            <p className="mt-2 text-xs leading-snug opacity-80">
              Chrome Web Store listing is pending — until then: unzip the
              download, open <code>arc://extensions</code> (or{' '}
              <code>chrome://extensions</code>), switch on Developer mode
              (top right), click Load unpacked, and choose the unzipped
              folder. Badges then appear on every Google Flights search.
            </p>
          )}
          <details className="mt-2 text-xs opacity-80">
            <summary className="cursor-pointer font-mono text-[11px] uppercase tracking-wider opacity-70">
              Prefer a bookmarklet?
            </summary>
            <p className="mt-1 leading-snug">
              Same predictions, no install: drag the button to your
              bookmarks bar and click it on any Google Flights results
              page. On Arc, copy the code and paste it into a pinned
              tab's URL, or run it in the console (⌘⌥J).
            </p>
            <p className="mt-2 flex items-center gap-2">
              <a
                href={BM_HREF}
                className="rounded-sm border border-rule-strong bg-paper-3 px-3 py-1.5 text-sm font-bold no-underline"
              >
                ☁ Contrail check
              </a>
              <button
                type="button"
                className="cursor-pointer rounded-sm border border-rule bg-paper px-2 py-1.5 text-xs"
                onClick={(e) => {
                  void navigator.clipboard.writeText(BM_CODE);
                  const b = e.currentTarget;
                  b.textContent = 'copied';
                  setTimeout(() => (b.textContent = 'copy code'), 1500);
                }}
              >
                copy code
              </button>
            </p>
          </details>
        </div>
        </>
      }
    >
      <style>{`
        .contrail-shimmer { position: relative; overflow: hidden; }
        .contrail-shimmer::after {
          content: '';
          position: absolute;
          inset: 0;
          transform: translateX(-100%);
          background: linear-gradient(90deg, transparent, rgba(24,24,56,0.10), transparent);
          animation: contrail-shimmer-sweep 1.4s ease-in-out infinite;
        }
        [data-theme='dark'] .contrail-shimmer::after {
          background: linear-gradient(90deg, transparent, rgba(255,255,255,0.09), transparent);
        }
        @keyframes contrail-shimmer-sweep { 100% { transform: translateX(100%); } }
        /* native date/time picker glyphs are UA-rendered and invisible on
           the dark theme unless the control opts into a dark color-scheme */
        [data-theme='dark'] input[type='date'],
        [data-theme='dark'] input[type='time'] {
          color-scheme: dark;
        }
      `}</style>
      <div className="p-3.5 md:p-5">
        {!result && (
          <div>
            <p className="mt-2 text-sm italic opacity-60">
              Choose a flight on the left and assess it to see its predicted
              contrail warming, the aircraft lever on its route, and
              lower-warming bookable alternatives.
            </p>
            <div className="mt-4">
              <WorldIdle land={land} />
            </div>
          </div>
        )}

        {result && (
          <>
            <div className="flex flex-wrap items-baseline gap-x-6 gap-y-2">
              <div>
                <span className="font-mono text-[11px] uppercase tracking-wider opacity-60">Contrail-warming percentile</span>
                <div className="text-4xl" style={{ color: pctColor(result.percentile) }}>
                  {result.percentile.toFixed(0)}
                  <span className="text-xl opacity-70">/100</span>
                </div>
              </div>
              <div>
                <span className="font-mono text-[11px] uppercase tracking-wider opacity-60">Expected contrail-only warming</span>
                <div className="text-xl">
                  {round1pct(result.expected_co2e_kg_per_pax).toLocaleString('en-US')}{' '}
                  <span className="text-sm opacity-70">
                    kg CO₂-eq / passenger{result.expected_co2e_kg_per_pax < 0 ? ' (cooling)' : ''}
                  </span>
                </div>
                <span className="font-mono text-[11px] opacity-50">
                  aircraft total ≈ {round1pct(result.expected_co2e_t_per_flight, 0.1).toLocaleString('en-US')} t · assumes {Math.round(result.pax_assumed ?? 140)} passengers
                </span>
              </div>
              {result.flagged_top10 && (
                <div className="rounded-sm border border-cardinal px-2 py-1 font-mono text-[11px] uppercase tracking-wider text-cardinal">
                  flagged: worst 10% of flights
                </div>
              )}
              {!result.flagged_top10 && result.percentile <= 25 && (
                <div
                  className="rounded-sm border px-2 py-1 font-mono text-[11px] uppercase tracking-wider"
                  style={{ borderColor: '#34936f', color: '#34936f' }}
                >
                  {result.expected_co2e_kg_per_pax < 0
                    ? '✓ predicted net-cooling flight'
                    : `✓ cleaner than ${100 - Math.round(result.percentile)}% of flights`}
                </div>
              )}
            </div>

            {result.reasons && result.reasons.length > 0 && (
              <div className="mt-4">
                <p className="font-mono text-[11px] uppercase tracking-wider opacity-60">
                  Why this prediction
                </p>
                <ul className="mt-1 max-w-[640px] list-disc pl-5 text-sm leading-snug opacity-90">
                  {result.reasons.map((r, i) => (
                    <li key={i} className="mt-0.5">{r}</li>
                  ))}
                </ul>
              </div>
            )}

            {result.aircraft_comparison && result.aircraft_comparison.length > 1 && (
              <div className="mt-4">
                <span className="font-mono text-[11px] uppercase tracking-wider opacity-60">
                  Same flight, by aircraft flown on this route
                </span>
                <div className="mt-1.5 flex flex-wrap gap-2">
                  {result.aircraft_comparison.map((a) => (
                    <span
                      key={a.icao}
                      className={`rounded-sm border px-2 py-1 font-mono text-xs ${a.icao === result.aircraft ? 'border-rule-strong font-bold' : 'border-rule opacity-80'}`}
                      style={{ color: pctText(a.percentile, dark) }}
                    >
                      {a.icao} · {a.percentile.toFixed(0)}
                    </span>
                  ))}
                </div>
              </div>
            )}

            {result.origin_ll && result.dest_ll && (
              <figure className="mt-5">
                <FlightMap
                  main={{ from: result.origin_ll, to: result.dest_ll, codes: [result.origin, result.dest] }}
                  mainColor={pctColor(result.percentile)}
                  alts={topAlts.map((f, i) => ({ key: `alt${i}`, legs: f.legs, color: pctColor(f.itin_percentile ?? f.worst_leg_percentile) }))}
                  land={land}
                  hoverKey={hoverKey}
                  onHover={setHoverKey}
                  labels={mapLabels}
                />
              </figure>
            )}

            {/* original-flight card */}
            <div
              className={`mt-5 flex flex-wrap items-center gap-x-4 gap-y-1 rounded-sm border-2 px-3 py-2 ${hoverKey === 'main' ? 'border-ink' : 'border-rule-strong'}`}
              onMouseEnter={() => setHoverKey('main')}
              onClick={() => setHoverKey((k) => (k === 'main' ? null : 'main'))}
              onMouseLeave={() => setHoverKey(null)}
            >
              {(() => {
                // Duffel lacks some carriers' bookable content (notably UA),
                // so the user's flight often matches only a CODESHARE listing
                // of the same physical flight — whose logo (EI/LH/AS...) must
                // not replace the carrier the user actually entered. In
                // flight-number mode the entered carrier's logo (from
                // Duffel's per-IATA logo CDN) always wins; the matched
                // itinerary's logo is used only in route mode or when the
                // carriers agree. onError hides the img if the CDN lacks
                // the carrier.
                const fnCarrier = mode === 'flightno'
                  ? flightNo.trim().toUpperCase().replace(/\s+/g, '').slice(0, 2)
                  : '';
                const fnLogo = /^[A-Z][A-Z0-9]$/.test(fnCarrier)
                  ? `https://assets.duffel.com/img/airlines/for-light-background/full-color-logo/${fnCarrier}.svg`
                  : null;
                const logo = fnLogo ?? origMatch?.airline_logo ?? null;
                return logo ? (
                  <img src={logo} alt={logo === fnLogo ? fnCarrier : origMatch?.airline ?? fnCarrier} width={26} height={26} loading="lazy" style={{ background: '#fff', borderRadius: 4, padding: 2, boxShadow: '0 0 0 1px rgba(0,0,0,0.12)' }} onError={(e) => { e.currentTarget.style.display = 'none'; }} />
                ) : (
                  <span className="inline-block h-3 w-3 rounded-full" style={{ background: pctColor(result.percentile) }} />
                );
              })()}
              <div className="flex min-w-[200px] flex-col">
                <span className="font-mono text-sm font-bold">
                  {resolvedLabel
                    ? resolvedLabel.split(' · ')[0]
                    : origMatch
                      ? `Your flight · likely ${origMatch.legs[0].carrier}`
                      : 'Your flight'}
                  <span className="ml-2 font-normal opacity-70">{result.origin} → {result.dest}</span>
                  <PctChip p={result.percentile} className="ml-3 text-xs" />
                </span>
                <span className="font-mono text-xs opacity-70">
                  {date} · {origMatch ? origMatch.dep_local.slice(11) : time}
                  {origMatch?.arr_local ? ` → ${origMatch.arr_local.slice(11)}` : ''}
                  {origMatch && durationMin(origMatch.duration) !== null
                    ? ` · ${fmtMin(durationMin(origMatch.duration) as number)}`
                    : estMin ? ` · ~${fmtMin(estMin)}` : ''}
                  {' · '}{result.aircraft}
                  {!result.route_in_corpus ? ' · hypothetical nonstop' : ''}
                </span>
              </div>
              {origPrice !== null && <span className="ml-auto font-mono text-sm opacity-80">${origPrice.toFixed(0)}</span>}
              {resolvedLabel && <span className="text-[11px] italic opacity-60">{resolvedLabel.split(' · ')[1]}</span>}
            </div>

            {flightsNote && <p className="mt-3 text-sm opacity-70">{flightsNote}</p>}
            {flights && flights.length === 0 && (
              <p className="mt-3 text-sm opacity-70">No bookable itineraries found in this window.</p>
            )}
            {flights && flights.length > 0 && pool.length === 0 && (
              <p className="mt-3 text-sm opacity-70">
                No nonstop alternatives in this window — uncheck "Nonstop
                alternatives only" to see connecting options.
              </p>
            )}
            {result && pool.length > 0 && betterPool.length === 0 && (
              <p className="mt-3 max-w-[640px] rounded-sm border px-3 py-2 text-sm" style={{ borderColor: '#34936f' }}>
                <strong style={{ color: '#34936f' }}>
                  ✓ Lowest expected warming in this window.
                </strong>{' '}
                Your chosen flight beats all {pool.length}{' '}
                {nonstopOnly ? 'nonstop ' : ''}alternative
                {pool.length > 1 ? 's' : ''} we checked within ±
                {flexH || 24} h — nice pick.
              </p>
            )}

            {altsBusy && (
              <div className="mt-3 flex flex-col gap-2" aria-live="polite">
                <span className="font-mono text-[11px] uppercase tracking-wider opacity-60">
                  Searching bookable flights within ±{flexH || 24} h…
                </span>
                {[0, 1, 2].map((i) => (
                  <div key={i} className="contrail-shimmer h-12 rounded-sm border border-rule bg-paper-2" />
                ))}
                <p className="text-xs italic opacity-60">
                  Live schedule search takes up to a minute — results appear here.
                </p>
              </div>
            )}
            {topAlts.length > 0 && (
              <div className="mt-2 flex flex-col gap-2">
                <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                  <span className="font-mono text-[11px] uppercase tracking-wider opacity-60">
                    Alternatives within ±{flexH || 24} h
                  </span>
                  <select
                    value={sortMode}
                    onChange={(e) => setSortMode(e.target.value as 'warming' | 'value' | 'time')}
                    className="max-w-full rounded-sm border border-rule bg-paper-2 px-1.5 py-0.5 font-mono text-[11px]"
                    aria-label="Sort alternatives"
                  >
                    <option value="warming">least warming</option>
                    <option value="value" disabled={origPrice === null}>
                      warming avoided per ${origPrice === null ? ' (needs your fare)' : ''}
                    </option>
                    <option value="time">warming avoided per added travel time</option>
                  </select>
                </div>
                {topAlts.map((f, i) => {
                  const dt = f.total_kg_per_pax - result.expected_co2e_kg_per_pax;
                  const altMin = durationMin(f.duration);
                  const dDur = altMin !== null && baselineMin !== null ? altMin - baselineMin : null;
                  const baseDep = origMatch ? origMatch.dep_local : `${date}T${time}`;
                  const dDep = (new Date(f.dep_local).getTime() - new Date(baseDep).getTime()) / 60000;
                  const nextDay = f.arr_local && f.dep_local.slice(0, 10) !== f.arr_local.slice(0, 10);
                  const altAc = [...new Set(f.legs.map((l) => l.aircraft))].join('/');
                  const key = `alt${i}`;
                  return (
                    <div
                      key={i}
                      className={`flex flex-wrap items-center gap-x-4 gap-y-1 rounded-sm border bg-paper-2 px-3 py-2 ${hoverKey === key ? 'border-ink' : 'border-rule'}`}
                      onMouseEnter={() => setHoverKey(key)}
                      onClick={() => setHoverKey((k) => (k === key ? null : key))}
                      onMouseLeave={() => setHoverKey(null)}
                    >
                      <div className="flex min-w-[240px] flex-1 flex-col">
                        <div className="flex items-center gap-x-4">
                      {f.airline_logo ? (
                        <img src={f.airline_logo} alt={f.airline ?? ''} width={26} height={26} loading="lazy" style={{ background: '#fff', borderRadius: 4, padding: 2, boxShadow: '0 0 0 1px rgba(0,0,0,0.12)' }} />
                      ) : (
                        <span className="inline-block h-3 w-3 rounded-full" style={{ background: pctColor(f.itin_percentile ?? f.worst_leg_percentile) }} />
                      )}
                      <div className="flex min-w-0 flex-col">
                        <span className="font-mono text-sm font-bold">
                          {f.legs.map((l) => l.carrier).join(' · ')}
                          <span className="ml-2 font-normal opacity-70">
                            {f.legs[0].from}{f.legs.slice(1).map((l) => ` → ${l.from}`).join('')} → {f.legs[f.legs.length - 1].to}
                          </span>
                          <PctChip p={f.itin_percentile ?? f.worst_leg_percentile} className="ml-3 text-xs" />
                          {f.total_kg_per_pax <= poolMinKg + 0.5 && (
                            <span
                              className="ml-3 my-1 inline-block rounded-sm border align-middle font-mono text-[10px] font-normal uppercase tracking-wider leading-none"
                              style={{ borderColor: '#34936f', color: '#34936f', padding: '7px 12px 8px' }}
                            >
                              ✓ lowest in window
                            </span>
                          )}
                        </span>
                        <span className="font-mono text-xs opacity-70">
                          {f.date ?? f.dep_local.slice(0, 10)} · {f.dep_local.slice(11)}
                          {f.arr_local ? ` → ${f.arr_local.slice(11)}${nextDay ? ' +1' : ''}` : ''}
                          {altMin !== null ? ` · ${fmtMin(altMin)}` : ''}
                          {f.n_stops > 0 ? ` · ${f.n_stops} stop${f.n_stops > 1 ? 's' : ''}` : ' · nonstop'}
                        </span>
                      </div>
                        </div>
                        {(() => {
                          const nights = f.legs.map((l) => l.night).filter((n): n is number => n !== undefined);
                          const altNight = nights.length ? Math.round(nights.reduce((a, b) => a + b, 0) / nights.length) : null;
                          const yourNight = Math.round(result.night_score);
                          const parts: string[] = [];
                          if (altNight !== null && altNight <= yourNight - 8) {
                            parts.push(`it flies more in daylight (${altNight}% night vs your ${yourNight}%)`);
                          }
                          const note = parts.length
                            ? `Cooler because ${parts[0]}.`
                            : 'Cooler thanks to schedule differences that avoid contrail-prone conditions.';
                          return <p className="mt-1 text-xs italic opacity-70">{note}</p>;
                        })()}
                      </div>
                      <div className="ml-auto flex flex-col items-end gap-0.5 text-right font-mono text-[11px]">
                        <span style={{ color: '#66C2A5' }}>{round1pct(dt).toLocaleString('en-US')} kg CO₂e vs yours</span>
                        {Number.isFinite(dDep) && <span className="opacity-75">{fmtDelta(dDep, 'dep')}</span>}
                        {dDur !== null && (
                          <span className="opacity-75">
                            {fmtDelta(dDur, 'dur')}
                            {f.n_stops > 0 ? ` (+${f.n_stops} stop${f.n_stops > 1 ? 's' : ''})` : ''}
                          </span>
                        )}
                        {dDur === null && f.n_stops > 0 && (
                          <span className="opacity-75">+{f.n_stops} stop{f.n_stops > 1 ? 's' : ''}</span>
                        )}
                        <span className="opacity-75">
                          {altAc === result.aircraft ? `same aircraft (${altAc})` : `${altAc} vs your ${result.aircraft}`}
                          {f.aircraft_estimated ? '*' : ''}
                        </span>
                        {f.price_usd > 0 && (
                          <span className="opacity-75">
                            ${f.price_usd.toFixed(0)}
                            {origPrice !== null ? ` (${f.price_usd >= origPrice ? '+' : '−'}$${Math.abs(f.price_usd - origPrice).toFixed(0)})` : ''}
                          </span>
                        )}
                      </div>
                    </div>
                  );
                })}
                {betterPool.length > 5 && (
                  <p className="text-xs opacity-60">
                    {betterPool.length - 5} more lower-warming options in this window — the five shown
                    {sortMode === 'warming'
                      ? ' are predicted to produce the least contrail warming.'
                      : sortMode === 'value'
                        ? ' are predicted to avoid the most warming per dollar above your fare.'
                        : ' are predicted to avoid the most warming per hour of additional travel time.'}
                  </p>
                )}
                <p className="text-xs italic opacity-60">
                  Bookable results come from the Duffel flight API, which
                  currently excludes some carriers (notably United and Delta)
                  except where their flights appear under partner codeshares —
                  so the lowest-warming flight in your window may not be shown.
                </p>
              </div>
            )}

            <p className="mt-5 max-w-[640px] text-sm italic opacity-70">
              A climatological expectation from schedule information alone — not a
              weather forecast. Percentile is relative to 36.7M scheduled commercial
              flights flown in 2025. Warming figures are per passenger, using
              typical passenger counts for each leg's aircraft; connecting
              itineraries sum their legs.
            </p>
          </>
        )}
      </div>
    </ToolShell>
  );
}
