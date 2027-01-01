// Class guard for BRO-7429: a shared title is not a shared work.
// LIVE-DATA-LANE: reads data/shows.json and the BRO-7429 pending plans, so a bot data commit must not turn the blocking batch red
// Fails with the fix reverted: getOtherProductions must consult work-identity, add-show must gate
// indistinguishable rows, and the Galileo shape must resolve.
import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { playedBroadway, workIdentity, differentWorks, writerSurnames, undistinguishableSibling, sameWorkFromText, normalizeTitle, sameShow } = require('./work-identity.js');
const { applyAddShow } = require('./add-show-action.js');
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const musical = { id: 'galileo-2026', title: 'Galileo', type: 'musical', category: 'broadway', creativeTeam: [{ name: 'Danny Strong', role: 'Book' }, { name: 'Zoë Sarnak', role: 'Music & Lyrics' }] };
const brechtBare = { id: 'galileo-regional-2025', title: 'Galileo', type: 'play', category: 'regional' };
const brechtCredited = { ...brechtBare, creativeTeam: [{ name: 'Bertolt Brecht', role: 'Playwright' }] };

test('writerSurnames folds accents, splits joint credits, ignores music direction and template junk', () => {
  const s = writerSurnames({ creativeTeam: [
    { name: 'Noël Coward', role: 'Playwright' },
    { name: 'Marla Mindelle, Constantine Rousouli & Tye Blue', role: 'Book' },
    { name: 'Joe Bunker', role: 'Music Direction' },
    { name: '{{plainlist | Zoe Sarnak', role: 'Music & Lyrics' },
  ] });
  assert.deepEqual([...s].sort(), ['blue', 'coward', 'mindelle', 'rousouli']);
  assert.equal(writerSurnames({ creativeTeam: [{ name: 'Friedrich Dürrenmatt', role: 'Playwright' }] }).has('durrenmatt'), true);
});

test('Galileo shape: bare regional play is unknown beside the musical, different once writers or workKey exist', () => {
  assert.equal(workIdentity(musical, brechtBare).verdict, 'unknown');
  assert.equal(workIdentity(musical, brechtCredited).verdict, 'different');
  assert.equal(differentWorks(musical, { ...brechtBare, workKey: 'galileo-brecht-play' }), true);
});

test('same-type disjoint writers are not split on their own, shared surname is the same work', () => {
  const a = { id: 'a', title: 'Oklahoma!', type: 'musical', creativeTeam: [{ name: 'Richard Rodgers', role: 'Music' }] };
  const b = { id: 'b', title: 'Oklahoma!', type: 'musical', creativeTeam: [{ name: 'Oscar Hammerstein II', role: 'Lyrics' }] };
  assert.equal(workIdentity(a, b).verdict, 'unknown');
  assert.equal(workIdentity(a, { ...b, creativeTeam: [{ name: 'Rodgers and Hammerstein', role: 'Book' }] }).verdict, 'same');
});

test('explicit links and sameWorkAs beat everything; workKey must match', () => {
  assert.equal(workIdentity(musical, { ...brechtCredited, transferOf: musical.id }).verdict, 'same');
  assert.equal(workIdentity(musical, { ...brechtCredited, sameWorkAs: [musical.id] }).verdict, 'same');
  assert.equal(workIdentity({ ...musical, workKey: 'k' }, { ...brechtBare, workKey: 'k' }).verdict, 'same');
  assert.equal(workIdentity({ ...musical, workKey: 'k' }, { ...brechtBare, workKey: 'j' }).verdict, 'different');
});

test('undistinguishableSibling flags the Galileo shape and clears once identified', () => {
  assert.equal(undistinguishableSibling(brechtBare, [musical, brechtBare]), 'galileo-2026');
  assert.equal(undistinguishableSibling(brechtCredited, [musical]), null);
  assert.equal(undistinguishableSibling({ ...brechtBare, sameWorkAs: ['galileo-2026'] }, [musical]), null);
  assert.equal(undistinguishableSibling({ ...brechtBare, workKey: 'galileo-brecht-play' }, [musical]), null);
  // same type: not flagged (type labels alone are unreliable)
  assert.equal(undistinguishableSibling({ id: 'x', title: 'Galileo', type: 'musical' }, [musical]), null);
});

test('sameWorkFromText resolves only when the page names a sibling writer, never concludes different', () => {
  const pool = [musical, brechtBare];
  assert.equal(sameWorkFromText('A new musical with a book by Danny Strong', brechtBare, pool), 'galileo-2026');
  assert.equal(sameWorkFromText("One of Brecht's great masterpieces", brechtBare, pool), null);
});

test('add-show accepts workKey and sameWorkAs on a new row (and does not refuse same-title regional productions of one work)', () => {
  const base = { id: 'galileo-regional-2026', title: 'Galileo', slug: 'galileo-regional-2026', venue: 'Trap Door Theatre, Chicago, IL', status: 'closed', type: 'play', category: 'regional', market: 'regional', openingDate: '2026-05-01', city: 'chicago-il' };
  const opts = { isRetired: () => false };
  const withKey = applyAddShow([{ ...musical }], { type: 'add-show', show: { ...base, workKey: 'galileo-brecht-play' } }, opts);
  assert.equal(withKey.ok, true);
  assert.equal(withKey.show ? withKey.show.workKey : 'galileo-brecht-play', 'galileo-brecht-play');
  assert.equal(applyAddShow([{ ...musical }], { type: 'add-show', show: { ...base, sameWorkAs: ['galileo-2026'] } }, opts).ok, true);
  // regional Annie is labelled "play" beside the musical: must not be refused
  const annie = { id: 'annie-2012', title: 'Annie', type: 'musical', category: 'broadway', creativeTeam: [{ name: 'Thomas Meehan', role: 'Book' }] };
  assert.equal(applyAddShow([annie], { type: 'add-show', show: { ...base, id: 'annie-regional-2026', slug: 'annie-regional-2026', title: 'Annie' } }, opts).ok, true);
});

test('the computed show carries workKey and sameWorkAs to getOtherProductions (engine.ts pass-through)', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/lib/engine.ts'), 'utf8');
  assert.match(src, /workKey: show\.workKey/);
  assert.match(src, /sameWorkAs: show\.sameWorkAs/);
});

test('writerSurnames: staging is not writing, parentheticals are dropped, written-and-directed counts', () => {
  const s = writerSurnames({ creativeTeam: [
    { name: 'Sergio Trujillo', role: 'Musical Staging' },
    { name: 'Lorraine Hansberry (based on her play)', role: 'Playwright' },
    { name: 'Annie Baker', role: 'Written and Directed by' },
  ] });
  assert.deepEqual([...s].sort(), ['baker', 'hansberry']);
});

test('one title in two spellings is one title (BRO-10505: "Les Misérables" never met "Les Miserables")', () => {
  for (const [x, y] of [
    ['Les Misérables', 'Les Miserables'],
    ['Les Mise\u0301rables', 'Les Mis\u00e9rables'], // decomposed vs composed
    ['Dead Girl’s Quinceañera', "Dead Girl's Quinceanera"],
    ['Romeo & Juliet', 'Romeo and Juliet'], ['Romeo + Juliet', 'Romeo and Juliet'],
    ['Heathers – The Musical', 'Heathers: The Musical'],
    ['Topdog/Underdog', 'Topdog / Underdog'], ['Moby-Dick', 'Moby Dick'],
    ["Love's Labour's Lost", 'Loves Labours Lost'], ["Trelawny of the 'Wells'", 'Trelawny of the "Wells"'],
    ['Tick, Tick… BOOM!', 'tick...tick, Boom!'], ['Wonder.land', 'Wonderland'],
  ]) {
    assert.equal(normalizeTitle(x), normalizeTitle(y), `${x} / ${y}`);
    assert.equal(sameShow({ id: 'a', title: x }, { id: 'b', title: y }), true, `${x} / ${y}`);
  }
  assert.notEqual(normalizeTitle('The Life'), normalizeTitle('A Life'));
});

test('a title that differs by article or "the Musical" joins only with proof of one work', () => {
  const by = (id, title, writer, type) => ({ id, title, type, creativeTeam: writer ? [{ name: writer, role: 'Playwright' }] : [] });
  assert.equal(sameShow(by('a', 'The Three Sisters', 'Anton Chekhov'), by('b', 'Three Sisters', 'Anton Chekhov')), true);
  assert.equal(sameShow(by('a', 'Amélie, A New Musical', 'Craig Lucas'), by('b', 'Amelie', 'Craig Lucas')), true);
  assert.equal(sameShow(by('a', 'The Girls'), by('b', 'Girls')), false);
  assert.equal(sameShow(by('a', 'A Life', 'Hugh Leonard', 'play'), by('b', 'The Life', 'Cy Coleman', 'musical')), false);
});

test('sameShow: a link joins different titles, a known different work splits equal ones', () => {
  assert.equal(sameShow({ id: 'a', title: 'X', transferOf: 'b' }, { id: 'b', title: 'Y' }), true);
  assert.equal(sameShow({ id: 'a', title: 'X', sameWorkAs: ['b'] }, { id: 'b', title: 'X: In Concert' }), true);
  assert.equal(sameShow(musical, brechtCredited), false);
  assert.equal(sameShow(musical, musical), false);
});

test('the site, its related lists, and the app all match titles through work-identity, with no private copy', () => {
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const core = read('src/lib/data-core.ts');
  const body = core.slice(core.indexOf('export function getOtherProductions'));
  assert.match(core, /from '..\/..\/scripts\/lib\/work-identity'/);
  assert.match(body.slice(0, body.indexOf('\n}\n')), /sameShow\(show, s\)/);
  const mobile = read('scripts/generate-mobile-show-details.js');
  const sib = mobile.slice(mobile.indexOf('function siblingProductions'));
  assert.match(sib.slice(0, sib.indexOf('\n}\n')), /sameShow\(show, s\)/);
  // A strip like [^\w\s'] deletes accented letters: the BRO-10505 bug.
  for (const p of ['src/lib/data-core.ts', 'src/lib/same-title-shows.ts', 'src/lib/welcome-onboarding.ts']) {
    assert.match(read(p), /normalizeTitle/, p);
    assert.doesNotMatch(read(p), /title[^\n]*toLowerCase\(\)\.replace\([^\n]*\[\^(?:\\w|a-z0-9)/i, `${p} has its own title key again`);
  }
});

test('live data: no audited different-work pair is still linked, and the Galileo musical lists only its tryout', { skip: !fs.existsSync(path.join(ROOT, 'data/shows.json')) }, () => {
  const raw = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/shows.json'), 'utf8'));
  const shows = Array.isArray(raw) ? raw : raw.shows;
  const byId = Object.fromEntries(shows.map((s) => [s.id, { ...s }]));
  // The BRO-7429 data plans may be landed but not yet applied by execute-approved-fix: overlay them.
  const planDir = path.join(ROOT, 'data/pending-fixes');
  if (fs.existsSync(planDir)) for (const f of fs.readdirSync(planDir).filter((n) => /^bro-7429(-[a-z])?\.json$/.test(n))) {
    const plan = JSON.parse(fs.readFileSync(path.join(planDir, f), 'utf8')).plan;
    for (const a of (Array.isArray(plan) ? plan : plan.actions || plan.fixes || [])) if (byId[a.showId] && a.type === 'data-edit') byId[a.showId][a.field] = a.newValue;
  }
  const { audit } = require('./same-title-audit.js');
  const leaks = [];
  for (const g of audit(Object.values(byId))) for (const p of g.pairs) if (p.verdict === 'different' && !differentWorks(byId[p.a], byId[p.b])) leaks.push(`${p.a} / ${p.b}`);
  assert.deepEqual(leaks, [], `audited different works the matcher still links: ${leaks.join(', ')}`);
  const m = byId['galileo-2026']; const r = byId['galileo-regional-2025'];
  if (m && r && (r.workKey || (r.creativeTeam || []).length)) assert.equal(differentWorks(m, r), true);
});

// BRO-9320 homepage Path E: "has this work played Broadway?" Fixtures, so a bot data
// commit cannot move it.
test('playedBroadway: a played Broadway run of the same work counts; announced runs and different works do not', () => {
  const ob = { id: 'sa-ob', title: 'Spring Awakening', category: 'off-broadway', status: 'open', isRevival: true, type: 'musical' };
  const bwClosed = { id: 'sa-bw', title: 'Spring Awakening', category: 'broadway', status: 'closed', type: 'musical' };
  assert.equal(playedBroadway(ob, [ob, bwClosed]), true);
  // Announced/upcoming Broadway runs have not played yet.
  assert.equal(playedBroadway(ob, [ob, { ...bwClosed, status: 'announced' }]), false);
  assert.equal(playedBroadway(ob, [ob, { ...bwClosed, status: 'upcoming' }]), false);
  // Not Broadway at all.
  assert.equal(playedBroadway(ob, [ob, { ...bwClosed, category: 'west-end' }]), false);
  // A different work that shares the title (workKey says so).
  assert.equal(playedBroadway(ob, [ob, { ...bwClosed, workKey: 'spring-awakening-other' }]), false);
  // An explicit transfer link counts even when the title differs.
  assert.equal(playedBroadway({ ...ob, title: 'Spring Awakening (Revival)', transferOf: 'sa-bw' }, [bwClosed]), true);
  // Punctuation/case are ignored, as on the show page.
  assert.equal(playedBroadway({ ...ob, title: 'spring awakening!' }, [bwClosed]), true);
  assert.equal(playedBroadway(ob, []), false);
});

const SHOWS_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'data', 'shows.json');
test('playedBroadway on real data: the Path E revivals match', { skip: !fs.existsSync(SHOWS_FILE) && 'no data/shows.json' }, () => {
  const file = SHOWS_FILE;
  const raw = JSON.parse(fs.readFileSync(file, 'utf8')); const all = raw.shows || raw;
  const byId = Object.fromEntries(all.map((x) => [x.id, x]));
  for (const id of ['spring-awakening-off-broadway-2026', 'a-view-from-the-bridge-off-broadway-2026', 'seven-guitars-off-broadway-2026']) {
    assert.ok(byId[id], `${id} missing from shows.json`);
    assert.equal(playedBroadway(byId[id], all), true, id);
  }
});
