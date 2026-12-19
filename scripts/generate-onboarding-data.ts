/**
 * Builds the data the app's quiz onboarding ships/fetches (BRO-6579):
 *   public/data/onboarding-cities.json  city picker (nyc, london, UK regional, touring)
 *   public/data/onboarding-hits.json    per city: its biggest titles; New York and London over the last
 *                                       HOME_YEARS (New York by tickets sold, BRO-9583), other cities by
 *                                       days played over YEARS; per touring city also `want` (BRO-6734)
 *
 * Every row derives from mobile-shows.json / uk-regional-venues.json / tour data; nothing is typed in.
 * Run: npx tsx scripts/generate-onboarding-data.ts
 */
import fs from 'fs';
import path from 'path';
import sharp from 'sharp';
import { getTourCities } from '../src/lib/data-tour-cities';
import { getAllShows } from '../src/lib/data-core';
import { getTourSchedule } from '../src/lib/data-tour-schedule';
import { attendanceSince, cityLists, compareHits, isLetterboxed, nationalTopTours, type TitleArt, type TourIn, type WantRow } from './lib/onboarding-tour-lists';

const ROOT = path.join(__dirname, '..');
const OUT_DIR = path.join(ROOT, 'public', 'data');
const YEARS = 10;
// New York and London: the shows people there most likely saw recently (owner 2026-12-19, BRO-9583: "the most
// seen shows from the last 2 or 3 years"). The app's subtitle reads this as "of the last 3 years".
const HOME_YEARS = 3;
const LONDON_FULL_SHARE = 0.9;
const TOP = 16;
const DAY = 86400000;

type Show = {
  id: string; t: string; s?: string; v?: string; ty?: string; st: string; cat?: string; od?: string; cd?: string;
  cs?: number; img?: { po?: string; th?: string };
};
const shows: Show[] = JSON.parse(fs.readFileSync(path.join(OUT_DIR, 'mobile-shows.json'), 'utf8')).shows;
const today = new Date();
const yearsAgo = (years: number) => new Date(today.getTime() - years * 365.25 * DAY);

const norm = (t: string) => t.toLowerCase().replace(/[:\-–]\s*(both|one|two)\s+parts?$/, '').replace(/\s+(both|one|two)\s+parts?$/, '').replace(/^the\s+/, '').replace(/[^a-z0-9]+/g, ' ').trim();
// Broadway was dark 2020-03-12 to 2021-09-14: those days are not days played.
const DARK_START = new Date('2020-03-12').getTime();
const DARK_END = new Date('2021-09-14').getTime();
const daysInWindow = (s: Show, windowStart: Date = yearsAgo(YEARS)) => {
  if (!s.od) return 0;
  // Closed with no closing date: the run length is unknown, so it earns no days (never counted to today).
  if (s.st === 'closed' && !s.cd) return 0;
  // Regional rows are often left 'open' with no closing date long after a short run; counting those to
  // today measures stale data, not run length. A regional run counts only with both dates.
  if (s.cat === 'regional' && !s.cd) return 0;
  const start = Math.max(new Date(s.od).getTime(), windowStart.getTime());
  const end = Math.min(s.cd ? new Date(s.cd).getTime() : today.getTime(), today.getTime());
  if (end <= start) return 0;
  let ms = end - start;
  if (s.cat === undefined || s.cat === 'broadway') {
    ms -= Math.max(0, Math.min(end, DARK_END) - Math.max(start, DARK_START));
  }
  return Math.max(0, Math.round(ms / DAY));
};

// Posters that are blur-padded landscape art (BRO-6734), filled in by main() before any list is built.
const badPosters = new Set<string>();
const isBad = (poster: string | undefined) => !!poster && (badPosters.has(poster) || badPosters.has(poster.split('?')[0]));

function loadAttendance(since: string): Map<string, number> | null {
  const file = path.join(ROOT, 'data', 'grosses-history.json');
  if (!fs.existsSync(file)) {
    console.warn('::warning::data/grosses-history.json missing: the New York onboarding list ranks by days played');
    return null;
  }
  const sold = attendanceSince(JSON.parse(fs.readFileSync(file, 'utf8')).weeks || {}, since);
  // A grosses key no production owns (a renamed slug) drops its tickets silently: name the big ones.
  const owned = new Set(shows.flatMap(s => [s.s, s.id]).filter(Boolean));
  const orphans = [...sold].filter(([k, n]) => !owned.has(k) && n >= 50000).map(([k, n]) => `${k} (${n})`);
  if (orphans.length) console.log(`grosses keys with no show row (tickets not counted): ${orphans.join(', ')}`);
  return sold;
}

function hitsFor(match: (s: Show) => boolean, opts: { years?: number; attendance?: Map<string, number> | null; fullShare?: number } = {}) {
  const windowStart = yearsAgo(opts.years ?? YEARS);
  // With fullShare, a title that played that share of the window counts as having played all of it: London's
  // long-runners all fill 3 years, and a month's gap between versions (Harry Potter, 2026) must not drop one.
  const fullDays = opts.fullShare ? Math.round((opts.years ?? YEARS) * 365.25 * opts.fullShare) : Infinity;
  const days = (p: Show) => daysInWindow(p, windowStart);
  const sold = opts.attendance;
  // Total days played since opening, used only to order ties; kept out of the file.
  const runOf = new Map<string, number>();
  const byTitle = new Map<string, Show[]>();
  for (const s of shows) {
    if (!match(s) || !s.od) continue;
    const k = norm(s.t);
    byTitle.set(k, [...(byTitle.get(k) || []), s]);
  }
  const rows = [...byTitle.values()].map(prods => {
    const played = prods.reduce((n, p) => n + days(p), 0);
    const runDays = prods.reduce((n, p) => n + daysInWindow(p, new Date(0)), 0);
    // Same key resolution as scripts/lib/grosses-lookup.js: the row's slug, else a legacy id key.
    const keyOf = (p: Show) => (p.s && sold?.has(p.s) ? p.s : sold?.has(p.id) ? p.id : null);
    const attendance = sold ? prods.reduce((n, p) => { const k = keyOf(p); return n + (k ? sold.get(k) || 0 : 0); }, 0) : undefined;
    // The production that played most in the window is the lead; poster comes from the newest production with art.
    const lead = [...prods].sort((a, b) => days(b) - days(a))[0];
    const art = [...prods].sort((a, b) => (a.od! < b.od! ? 1 : -1)).find(p => (p.img?.po || p.img?.th) && !isBad(p.img?.po || p.img?.th));
    if (!art) return null;
    runOf.set(lead.id, runDays);
    return {
      title: lead.t,
      showId: lead.id,
      poster: art.img!.po || art.img!.th,
      days: played,
      ...(attendance !== undefined ? { attendance } : {}),
      score: lead.cs ?? null,
      productions: prods
        .filter(p => days(p) > 0)
        .sort((a, b) => (a.od! < b.od! ? -1 : 1))
        .map(p => ({ showId: p.id, opened: p.od, closed: p.cd ?? null })),
    };
  }).filter((r): r is NonNullable<typeof r> => r !== null);
  return rows
    .filter(r => r.days > 0)
    .sort((a, b) => compareHits(
      { ...a, days: Math.min(a.days, fullDays), runDays: runOf.get(a.showId) },
      { ...b, days: Math.min(b.days, fullDays), runDays: runOf.get(b.showId) },
    ))
    .slice(0, TOP);
}

async function main() {
  // Scan every poster once: a blur-padded one never reaches a quiz grid (BRO-6734).
  // BRO-7744: each file is decoded once, four at a time (serial decoding of ~8.5k
  // images took ~80s of every rebuild-fast run). A poster string is still judged
  // with its own show's regional flag, so the result matches the old serial loop.
  const byFile = new Map<string, { p: string; regional: boolean }[]>();
  for (const s of shows) {
    for (const p of [s.img?.po, s.img?.th]) {
      if (!p) continue;
      const file = path.join(ROOT, 'public', p.split('?')[0]);
      byFile.set(file, [...(byFile.get(file) || []), { p, regional: s.cat === 'regional' }]);
    }
  }
  const files = [...byFile.keys()];
  let next = 0;
  const worker = async () => {
    while (next < files.length) {
      const file = files[next++];
      if (!fs.existsSync(file)) continue;
      try {
        const { data, info } = await sharp(file).greyscale().raw().toBuffer({ resolveWithObject: true });
        const px = new Uint8Array(data.buffer, data.byteOffset, data.length);
        const verdict = new Map<boolean, boolean>();
        for (const { p, regional } of byFile.get(file)!) {
          if (!verdict.has(regional)) verdict.set(regional, isLetterboxed(px, info.width, info.height, regional));
          if (verdict.get(regional)) { badPosters.add(p); badPosters.add(p.split('?')[0]); }
        }
      } catch { /* unreadable image: leave it to the existing checks */ }
    }
  };
  await Promise.all(Array.from({ length: 4 }, worker));
  console.log('blur-padded posters left out', badPosters.size);
  const ukRegional: { match: string; city: string; aliases?: string[] }[] = JSON.parse(
    fs.readFileSync(path.join(ROOT, 'data', 'uk-regional-venues.json'), 'utf8'),
  );

  const cities: any[] = [
    { id: 'nyc', name: 'New York', kind: 'home', market: 'nyc' },
    { id: 'london', name: 'London', kind: 'home', market: 'london' },
  ];
  const hits: Record<string, any[]> = {
    nyc: hitsFor(s => s.cat === undefined || s.cat === 'broadway', {
      years: HOME_YEARS,
      attendance: loadAttendance(yearsAgo(HOME_YEARS).toISOString().slice(0, 10)),
    }),
    // No public ticket counts for the West End: days played over the same recent window.
    london: hitsFor(s => s.cat === 'west-end', { years: HOME_YEARS, fullShare: LONDON_FULL_SHARE }),
  };

  // A city gets its own hit list only with this many distinct titles that played in the window and have
  // art; below it the app falls back to the home market's list (listed in `fallback`). Never padded.
  const MIN_CITY_HITS = 5;
  const fallback: Record<string, string> = {};

  const seenUk = new Set<string>();
  for (const v of ukRegional) {
    if (seenUk.has(v.city)) continue;
    seenUk.add(v.city);
    const id = `uk-${norm(v.city).replace(/ /g, '-')}`;
    cities.push({ id, name: v.city, kind: 'uk-regional', market: 'london' });
    // Venues of this city (a city can have several rows in uk-regional-venues.json).
    const keys = ukRegional.filter(r => r.city === v.city).flatMap(r => [r.match, ...(r.aliases || [])]).map(k => k.toLowerCase());
    const own = hitsFor(s => s.cat === 'regional' && !!s.v && keys.some(k => s.v!.toLowerCase().includes(k)));
    if (own.length >= MIN_CITY_HITS) hits[id] = own; else fallback[id] = 'london';
  }
  for (const c of getTourCities().values()) {
    cities.push({
      id: `tour-${c.slug}`, name: c.city, kind: 'tour', market: 'nyc',
      tag: /^Chicago\b/.test(c.city) ? 'Local shows + tours' : 'Touring city',
    });
  }

  // Chicago is a first-class app market (local shows + tours), not just a tour stop.
  if (!cities.some(c => /^Chicago\b/.test(c.name))) {
    cities.push({ id: 'chicago', name: 'Chicago', kind: 'tour', market: 'chicago', tag: 'Local shows + tours' });
  }
  const chicago = cities.find(c => /^Chicago\b/.test(c.name))!;
  {
    // Local Chicago productions (venue "..., Chicago, IL"); tour stops stay out, their venue text lists many cities.
    const own = hitsFor(s => s.cat === 'regional' && /,\s*Chicago,\s*IL\s*$/i.test(s.v || ''));
    if (own.length >= MIN_CITY_HITS) hits[chicago.id] = own; else fallback[chicago.id] = 'nyc';
  }

  // Touring cities (BRO-6734): their own Seen and Want lists from the tour stops, never New York's.
  const ymd = (d: Date) => d.toISOString().slice(0, 10);
  const tours: TourIn[] = getAllShows()
    .filter(s => s.category === 'tour')
    .map(s => ({ id: s.id, title: s.title, status: s.status, score: s.criticScore?.score != null ? Math.round(s.criticScore.score) : null, stops: getTourSchedule(s.id) }))
    .filter(t => t.stops.length > 0);
  // A tour's poster is its Broadway (else West End) production's: the tour rows carry no art of their own.
  const artByTitle = new Map<string, TitleArt>();
  for (const cat of ['west-end', 'broadway'] as const) {
    const isCat = (s: Show) => (cat === 'broadway' ? s.cat === undefined || s.cat === 'broadway' : s.cat === cat);
    const byTitle = new Map<string, Show[]>();
    for (const s of shows) if (isCat(s)) byTitle.set(norm(s.t), [...(byTitle.get(norm(s.t)) || []), s]);
    for (const [k, prods] of byTitle) {
      const art = [...prods].sort((a, b) => ((a.od || '') < (b.od || '') ? 1 : -1)).find(p => p.img?.po && !isBad(p.img.po));
      if (!art) continue;
      artByTitle.set(k, { poster: art.img!.po!, showId: art.id, days: prods.reduce((n, p) => n + daysInWindow(p), 0) });
    }
  }
  // BRO-6914 item 4: Broadway key art carries Broadway-only text ("ON BROADWAY", closing dates, anniversary
  // badges). scripts/audit-tour-art.js vision-checks each tour's candidate posters and records the first clean
  // one (or null = none clean, so the title is left out rather than shown with wrong art).
  const tourArt: Record<string, string | null> = fs.existsSync(path.join(ROOT, 'src/config/onboarding-tour-art.json'))
    ? JSON.parse(fs.readFileSync(path.join(ROOT, 'src/config/onboarding-tour-art.json'), 'utf8')) : {};
  const cleanByTitle = new Map<string, string | null>();
  for (const t of tours) {
    if (!(t.id in tourArt)) continue;
    const k = norm(t.title);
    if (!cleanByTitle.get(k)) cleanByTitle.set(k, tourArt[t.id]);
  }
  const artFor = (t: string): TitleArt | null => {
    const k = norm(t);
    const base = artByTitle.get(k) ?? null;
    if (!cleanByTitle.has(k)) return base;
    const clean = cleanByTitle.get(k);
    if (!clean) return null;
    return { poster: clean, showId: base?.showId ?? '', days: base?.days ?? 0 };
  };
  const tourInput = { tours, art: artFor, badPoster: isBad, today: ymd(today), windowStart: ymd(yearsAgo(YEARS)) };
  const topUp = nationalTopTours(tourInput);
  const want: Record<string, WantRow[]> = {};
  const chicagoLocalWant: WantRow[] = shows
    .filter(s => s.cat === 'regional' && /,\s*Chicago,\s*IL\s*$/i.test(s.v || '') && ['open', 'previews', 'upcoming'].includes(s.st) && s.img?.po && !isBad(s.img.po))
    .sort((a, b) => (b.cs ?? 0) - (a.cs ?? 0))
    .map(s => ({ showId: s.id, title: s.t, poster: s.img!.po!, score: s.cs ?? null, category: 'regional', note: (s.v || '').replace(/,\s*Chicago,\s*IL\s*$/i, '') || null }));
  for (const c of cities.filter(x => x.kind === 'tour')) {
    const tc = getTourCities().get(String(c.id).replace(/^tour-/, ''));
    if (!tc) continue;
    const isChicago = c.id === chicago.id;
    const out = cityLists({
      ...tourInput,
      cityName: tc.city,
      localSeen: isChicago ? (hits[c.id] ?? []) : [],
      localWant: isChicago ? chicagoLocalWant : [],
      topUp,
    });
    c.stops = out.stops;
    if (out.seen.length >= MIN_CITY_HITS) { hits[c.id] = out.seen; delete fallback[c.id]; }
    if (out.want.length > 0) want[c.id] = out.want;
  }

  const stamp = today.toISOString().slice(0, 10);
  // Rewrite a file only when its content changed, ignoring the `generated` date. Open runs grow a day
  // each day, so hits change daily; this only avoids a pure date-stamp rewrite of identical data.
  const writeIfChanged = (name: string, body: Record<string, unknown>) => {
    const file = path.join(OUT_DIR, name);
    const strip = (o: any) => JSON.stringify({ ...o, generated: undefined });
    try {
      if (strip(JSON.parse(fs.readFileSync(file, 'utf8'))) === strip(body)) return console.log(`${name}: unchanged`);
    } catch { /* missing or unreadable: write it */ }
    fs.writeFileSync(file, JSON.stringify({ generated: stamp, ...body }) + '\n');
    console.log(`${name}: written`);
  };
  writeIfChanged('onboarding-cities.json', { cities });
  // windowYears describes the New York and London lists (and UK regions, which use London's). Touring cities'
  // own lists use YEARS but their subtitle never quotes a window (app lib/quiz-onboarding/touring.ts seenSubtitle).
  writeIfChanged('onboarding-hits.json', { windowYears: HOME_YEARS, minCityHits: MIN_CITY_HITS, hits, fallback, want });
  for (const [k, v] of Object.entries(hits)) console.log(k, v.length, v.slice(0, 5).map(h => `${h.title}(${h.attendance != null ? `${h.attendance} sold` : `${h.days}d`})`).join(', '));
  console.log('cities', cities.length, 'own lists', Object.keys(hits).length, 'fallback', Object.keys(fallback).length);
  console.log('fallback', Object.entries(fallback).map(([k, v]) => `${k}->${v}`).join(' '));
}

main().catch(e => { console.error(e); process.exit(1); });
