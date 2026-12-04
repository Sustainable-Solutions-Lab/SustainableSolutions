// Per-person Google Scholar citation history for the People page.
// For every row in src/data/people.json with a scholar_url, fetch the
// profile page and record total citations and the citations-per-year bars.
// Output: templates/people-scholar.json, keyed by Scholar user id.
// Runs as part of `npm run refresh-scholar` (monthly launchd job).
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';

const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const OUT = resolve('templates/people-scholar.json');
const people = JSON.parse(readFileSync(resolve('src/data/people.json'), 'utf8'));
const prev = existsSync(OUT) ? JSON.parse(readFileSync(OUT, 'utf8')) : {};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function userId(url) {
  const m = /[?&]user=([\w-]+)/.exec(url ?? '');
  return m ? m[1] : null;
}

function parse(html) {
  // Totals table: first row is "Citations | All | Since YYYY".
  const std = [...html.matchAll(/class="gsc_rsb_std">(\d+)</g)].map((m) => +m[1]);
  const total = std.length ? std[0] : null;
  // Bar chart: years in order, then bars carrying a z-index that counts
  // back from the most recent year; years with no citations have no bar.
  const years = [...html.matchAll(/class="gsc_g_t"[^>]*>(\d{4})</g)].map((m) => +m[1]);
  const bars = [...html.matchAll(/class="gsc_g_a"[^>]*z-index:(\d+)[^>]*>\s*<span class="gsc_g_al">(\d+)</g)]
    .map((m) => ({ z: +m[1], count: +m[2] }));
  const byYear = new Map(years.map((y) => [y, 0]));
  for (const b of bars) {
    const y = years[years.length - b.z];
    if (y !== undefined) byYear.set(y, b.count);
  }
  return { total, citations: [...byYear].map(([year, count]) => ({ year, count })) };
}

const out = { ...prev };
let ok = 0, failed = 0;
const ids = [...new Set(people.map((p) => userId(p.scholar_url)).filter(Boolean))];
for (const id of ids) {
  const url = `https://scholar.google.com/citations?user=${id}&hl=en`;
  try {
    const res = await fetch(url, { headers: { 'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9' } });
    const html = await res.text();
    if (!res.ok || /not a robot|recaptcha|gs_captcha/i.test(html)) throw new Error(`HTTP ${res.status} or CAPTCHA`);
    const d = parse(html);
    if (d.total == null) throw new Error('no citation table');
    out[id] = { ...d, fetched: new Date().toISOString().slice(0, 10) };
    ok++;
  } catch (e) {
    failed++;
    console.warn(`[people-scholar] ${id}: ${e.message} (kept previous data)`);
  }
  await wait(4000 + Math.random() * 3000);
}
writeFileSync(OUT, JSON.stringify(out, null, 2) + '\n');
console.log(`[people-scholar] ${ok} profiles refreshed, ${failed} failed → ${OUT}`);
