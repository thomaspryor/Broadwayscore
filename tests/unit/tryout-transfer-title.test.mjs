// BRO-9742: "Dolly broadway reviews" searches landed on the closed Nashville tryout page, whose
// <title> ("Dolly ... Nashville Reviews: Rave 84/100") read like the Broadway show's reviews while the
// Broadway page (in previews) had no reviews to offer. A US tryout that moved to Broadway now says
// "Tryout" in its <title>/description, and a Broadway page with no score yet names its tryout's score
// in its description. Runs the REAL generateMetadata on synthetic rows (CLAUDE.md rule 15), so
// reverting the page change reddens it.
// LIVE-DATA-LANE: generateMetadata imports data-core, which loads the private core data (reviews, grosses) even though the rows asserted on are synthetic.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

const run = (code) => execFileSync(process.execPath, ['--import', 'tsx', '-e', code], {
  encoding: 'utf8', env: { ...process.env, NEXT_PUBLIC_FEATURES: 'regional' }, cwd: new URL('../..', import.meta.url).pathname, maxBuffer: 256 * 1024 * 1024,
}).trim();

const HARNESS = `
  const Module = require('node:module');
  const rows = {};
  const originalLoad = Module._load;
  Module._load = function(id, ...args) {
    if (id === '@/lib/data-core') {
      const actual = originalLoad.call(this, id, ...args);
      return { ...actual, getShowBySlug: (slug) => rows[slug], getShowById: (id) => Object.values(rows).find(r => r.id === id) };
    }
    if (/data\\/(cast-manifest|actor-slugs|video-reviews)\\.json$/.test(id)) return {};
    return originalLoad.call(this, id, ...args);
  };
  const { generateMetadata } = require('./src/app/show/[slug]/page.tsx');
  const scored = { score: 84, reviewCount: 6, tier1Count: 2, tier2Count: 2, reviews: [] };
  const add = (row) => { rows[row.slug] = { type: 'musical', synopsis: '', id: row.slug, ...row }; };
  const meta = (slug) => generateMetadata({ params: Promise.resolve({ slug }) });
  const dir = (name) => [{ role: 'Director', name }];
  add({ slug: 'zz-tryout', creativeTeam: dir('Bartlett Sher'), title: 'Zz Musical', category: 'regional', market: 'regional', status: 'closed', venue: 'Fisher Center for the Performing Arts, Nashville, TN', transferredTo: 'zz-bway', criticScore: scored, openingDate: '2025-08-08', closingDate: '2025-08-31' });
  add({ slug: 'zz-bway', creativeTeam: dir('Bartlett Sher'), title: 'Zz Musical', category: 'broadway', market: 'broadway', status: 'previews', venue: 'St. James Theatre', transferOf: 'zz-tryout', openingDate: '2099-01-19', criticScore: { score: null, reviewCount: 0, reviews: [] } });
  // A title-only link to another production (different director): no "Tryout" claim on either page.
  add({ slug: 'ww-tryout', title: 'Ww Musical', category: 'regional', market: 'regional', status: 'closed', venue: 'Marriott Theatre, Lincolnshire, IL', transferredTo: 'ww-bway', creativeTeam: dir('Someone Else'), criticScore: scored, openingDate: '2023-01-01', closingDate: '2023-02-01' });
  add({ slug: 'ww-bway', title: 'Ww Musical', category: 'broadway', market: 'broadway', status: 'previews', venue: 'Majestic Theatre', transferOf: 'ww-tryout', creativeTeam: dir('George C. Wolfe'), openingDate: '2099-01-19', criticScore: { score: null, reviewCount: 0, reviews: [] } });
  // A tour leg carries no transferredTo itself: its parent's link counts. No city in the venue: "pre-Broadway tryout".
  add({ slug: 'vv-tour', title: 'Vv Musical', category: 'regional', market: 'regional', status: 'closed', venue: 'Pre-Broadway Tour', transferredTo: 'vv-bway', creativeTeam: dir('Jo Smith'), criticScore: scored, openingDate: '2025-01-01', closingDate: '2025-03-01' });
  add({ slug: 'vv-leg', title: 'Vv Musical', category: 'regional', market: 'regional', status: 'closed', venue: 'Somewhere Hall', tourParent: 'vv-tour', criticScore: scored, openingDate: '2025-01-01', closingDate: '2025-02-01' });
  add({ slug: 'vv-bway', title: 'Vv Musical', category: 'broadway', market: 'broadway', status: 'previews', venue: 'Shubert Theatre', transferOf: 'vv-tour', creativeTeam: dir('Jo Smith'), openingDate: '2099-01-19', criticScore: { score: null, reviewCount: 0, reviews: [] } });
  // One-way: the Broadway row now names another source, so the old tryout row makes no claim.
  add({ slug: 'uu-tryout', title: 'Uu Musical', category: 'regional', market: 'regional', status: 'closed', venue: 'Arena Stage, Washington, DC', transferredTo: 'uu-bway', creativeTeam: dir('Jo Smith'), criticScore: scored, openingDate: '2024-01-01', closingDate: '2024-02-01' });
  add({ slug: 'uu-bway', title: 'Uu Musical', category: 'broadway', market: 'broadway', status: 'previews', venue: 'Booth Theatre', transferOf: 'someone-else', creativeTeam: dir('Jo Smith'), openingDate: '2099-01-19', criticScore: { score: null, reviewCount: 0, reviews: [] } });
  add({ slug: 'zz-plain', title: 'Yy Play', category: 'regional', market: 'regional', status: 'closed', venue: 'Arena Stage, Washington, DC', criticScore: scored, openingDate: '2025-01-01', closingDate: '2025-02-01' });
`;

test('a US tryout that moved to Broadway says "Tryout" in its title and description; a Broadway page with no score names the tryout score', () => {
  const out = JSON.parse(run(`${HARNESS}
    (async () => {
      const t = await meta('zz-tryout'), b = await meta('zz-bway'), p = await meta('zz-plain'), wt = await meta('ww-tryout'), wb = await meta('ww-bway'), vl = await meta('vv-leg'), vt = await meta('vv-tour'), ut = await meta('uu-tryout');
      const pair = (m) => [m.title.absolute, m.description];
      console.log(JSON.stringify({ t: pair(t), b: pair(b), p: pair(p), wt: pair(wt), wb: pair(wb), vl: pair(vl), vt: pair(vt), ut: pair(ut) }));
    })();`).split('\n').pop());
  assert.match(out.t[0], /^Zz Musical Nashville Tryout Reviews/);
  assert.match(out.t[1], /Zz Musical's Nashville tryout/);
  assert.match(out.b[0], /^Zz Musical Reviews on Broadway/);
  assert.match(out.b[1], /Its Nashville tryout scored 84\/100 from 6 critics\./);
  // A regional show that never transferred keeps its title as it was.
  assert.match(out.p[0], /^Yy Play Washington Reviews/);
  assert.doesNotMatch(out.p[0] + out.p[1], /tryout/i);
  assert.match(out.wt[0], /^Ww Musical Lincolnshire Reviews/);
  assert.doesNotMatch(out.wt[0] + out.wt[1] + out.wb[1], /tryout/i);
  assert.match(out.vl[0], /^Vv Musical Tryout/);
  assert.match(out.vt[1], /Vv Musical's pre-Broadway tryout/);
  assert.doesNotMatch(out.vt[1], /in a regional production/);
  assert.doesNotMatch(out.ut[0] + out.ut[1], /tryout/i);
});
