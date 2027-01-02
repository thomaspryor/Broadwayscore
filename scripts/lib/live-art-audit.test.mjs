import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { selectLiveShows, collectionShowIds, showsToAudit, artFilesToAudit, collapseRowsByShow, AUDITED_FORMATS, classifyResult, buildReport, buildLiveArtAlert, isReviewedArt, confirmVerdict, alertableRows, sweepProvesClean } = require('./live-art-audit.js');
const reviewed = require('./live-art-reviewed.json');
const { findStaleReviewedArt, pruneReviewedArt, pruneLooksSafe, showIdsWithChangedArt, staleForShows } = require('./live-art-reviewed-stale.js');
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

test('selectLiveShows keeps live statuses with a thumbnail or poster', () => {
  const shows = [
    { id: 'a', status: 'open', images: { thumbnail: '/images/shows/a/thumbnail.webp' } },
    { id: 'b', status: 'closed', images: { thumbnail: '/x.webp' } },
    { id: 'c', status: 'previews', images: {} },
    { id: 'd', status: 'announced', images: { thumbnail: '/images/shows/d/thumbnail.webp' } },
  ];
  assert.deepEqual(selectLiveShows(shows).map(s => s.id), ['a', 'd']);
  assert.deepEqual(selectLiveShows(shows, { showId: 'd' }).map(s => s.id), ['d']);
});

test('classifyResult flags wrong-work art and ignores press stills / low confidence', () => {
  assert.equal(classifyResult({ match: true, confidence: 'high', issues: [] }), null);
  assert.deepEqual(classifyResult({ match: false, confidence: 'high', issues: ['wrong_show'], imageType: 'other' }), { kind: 'wrong_show', errored: false });
  assert.equal(classifyResult({ match: false, confidence: 'medium', issues: ['non_theatre_work'], imageType: 'other' }).kind, 'non_theatre_work');
  assert.equal(classifyResult({ match: false, confidence: 'high', issues: ['production_photo'], imageType: 'production_still' }), null);
  // A press still of ANOTHER show is still wrong-work art.
  assert.equal(classifyResult({ match: false, confidence: 'high', issues: ['wrong_show'], imageType: 'headshot_cast' }).kind, 'wrong_show');
  assert.equal(classifyResult({ match: false, confidence: 'low', issues: ['wrong_show'], imageType: 'other' }), null);
  assert.equal(classifyResult({ match: false, confidence: 'high', issues: ['closing_ad'], imageType: 'other' }), null);
});

test('classifyResult reports verifier errors as errored, never as wrong art', () => {
  assert.deepEqual(classifyResult({ match: true, confidence: 'low', issues: ['api_error'] }), { kind: 'error', errored: true });
  assert.equal(classifyResult({ skipped: true, match: true }).errored, true);
  assert.equal(classifyResult({ match: null, confidence: 'error', issues: [] }).errored, true);
});

test('buildReport separates flagged rows from errors and counts kinds', () => {
  const rep = buildReport([
    { id: 'a', title: 'A', kind: 'wrong_show', errored: false },
    { id: 'b', title: 'B', kind: 'wrong_show', errored: false },
    { id: 'c', title: 'C', kind: 'error', errored: true, description: 'x' },
  ], { totalChecked: 10, generatedAt: 'T' });
  assert.equal(rep.flaggedCount, 2);
  assert.equal(rep.errorCount, 1);
  assert.deepEqual(rep.byKind, { wrong_show: 2 });
  assert.equal(rep.advisory, true);
});

test('buildLiveArtAlert is null with no rows and one stable-key rollup otherwise', () => {
  assert.equal(buildLiveArtAlert([]), null);
  const a = buildLiveArtAlert([{ id: 'a', title: 'A', kind: 'wrong_show', description: 'ring' }]);
  assert.equal(a.conditionKey, 'live-show-art:wrong-work');
  assert.equal(a.disposition, 'auto');
  assert.match(a.description, /\(a\) \[wrong_show\]/);
});

test('selectLiveShows keeps a live show that has only a poster (BRO-6995)', () => {
  const shows = [
    { id: 'p', status: 'open', images: { thumbnail: null, poster: '/images/shows/p/poster.jpg' } },
    { id: 'h', status: 'open', images: { hero: '/images/shows/h/hero.jpg' } },
    { id: 'n', status: 'open', images: {} },
  ];
  assert.deepEqual(selectLiveShows(shows).map(s => s.id), ['p', 'h']);
});

test('artFilesToAudit covers thumbnail, poster and hero once per distinct path (BRO-6997)', () => {
  assert.deepEqual(AUDITED_FORMATS, ['thumbnail', 'poster', 'hero']);
  const both = artFilesToAudit({ images: { thumbnail: '/t.jpg', poster: '/p.jpg', hero: '/h.jpg' } });
  assert.deepEqual(both, [{ format: 'thumbnail', path: '/t.jpg' }, { format: 'poster', path: '/p.jpg' }, { format: 'hero', path: '/h.jpg' }]);
  const same = artFilesToAudit({ images: { thumbnail: '/t.jpg', poster: '/t.jpg' } });
  assert.deepEqual(same, [{ format: 'thumbnail', path: '/t.jpg' }]);
  assert.deepEqual(artFilesToAudit({ images: {} }), []);
  assert.deepEqual(artFilesToAudit(null), []);
});

test('collapseRowsByShow gives one row per show and prefers a verdict over an error', () => {
  const rows = collapseRowsByShow([
    { id: 'a', format: 'thumbnail', kind: 'wrong_show', errored: false },
    { id: 'a', format: 'poster', kind: 'wrong_show', errored: false },
    { id: 'b', format: 'thumbnail', kind: 'error', errored: true },
    { id: 'b', format: 'poster', kind: 'wrong_show', errored: false },
    { id: 'c', format: 'poster', kind: 'error', errored: true },
  ]);
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.find(r => r.id === 'a').formats, ['thumbnail', 'poster']);
  const b = rows.find(r => r.id === 'b');
  assert.equal(b.errored, false);
  assert.deepEqual(b.formats, ['poster']);
  assert.equal(rows.find(r => r.id === 'c').errored, true);
});

test('buildLiveArtAlert names the flagged formats', () => {
  const a = buildLiveArtAlert([{ id: 'r', title: 'Rope', kind: 'wrong_show', formats: ['poster'], description: 'Lost Boys' }]);
  assert.match(a.description, /\(r\) \[wrong_show\] \(poster\)/);
});

test('classifyResult ignores strictFieldsMissing: the sweep never asks for strict fields (BRO-6995)', () => {
  // What verifyImage returns for the sweep's non-strict call: no workConfirmed, strictFieldsMissing true.
  const base = { confidence: 'high', workConfirmed: false, strictFieldsMissing: true, productionMatch: 'unknown' };
  assert.deepEqual(classifyResult({ ...base, match: false, issues: ['wrong_show'], imageType: 'promotional_art' }), { kind: 'wrong_show', errored: false });
  // The old strict check filed every passing answer as an error row (BRO-6995).
  assert.equal(classifyResult({ ...base, match: true, issues: [] }), null);
  assert.equal(classifyResult({ ...base, match: true, confidence: 'medium', issues: [] }), null);
  // Real failures stay errors.
  assert.equal(classifyResult({ ...base, match: true, confidence: 'low', issues: ['download_error'] }).errored, true);
});

test('classifyResult keeps a hero row only at high confidence (BRO-6997)', () => {
  const r = (confidence) => ({ match: false, confidence, issues: ['wrong_show'] });
  assert.equal(classifyResult(r('medium'), { format: 'hero' }), null);
  assert.deepEqual(classifyResult(r('high'), { format: 'hero' }), { kind: 'wrong_show', errored: false });
  assert.deepEqual(classifyResult(r('medium'), { format: 'poster' }), { kind: 'wrong_show', errored: false });
});

test('classifyResult drops generic_image and non_theatre_work for special events, not wrong_show (BRO-6997)', () => {
  const r = (issues) => ({ match: false, confidence: 'high', issues });
  assert.equal(classifyResult(r(['generic_image']), { showType: 'special' }), null);
  assert.equal(classifyResult(r(['non_theatre_work']), { showType: 'special' }), null);
  assert.deepEqual(classifyResult(r(['wrong_show']), { showType: 'special' }), { kind: 'wrong_show', errored: false });
  assert.deepEqual(classifyResult(r(['generic_image']), { showType: 'play' }), { kind: 'generic_image', errored: false });
});

test('classifyResult ignores wrong_production but keeps wrong_show, whatever the description says (BRO-6836)', () => {
  const base = { match: false, confidence: 'high', imageType: 'promotional_art' };
  assert.equal(classifyResult({ ...base, issues: ['wrong_production'], description: "The image shows the correct title 'Montauk' but lists another director." }), null);
  assert.equal(classifyResult({ ...base, issues: ['wrong_production'], description: "States 'DIRECT FROM LONDON'S WEST END', a different production origin." }), null);
  for (const description of ['A poster for The Lost Boys, not the correct title Rope.', "Shows the correct title 'Endgame' but credits a different playwright."]) {
    assert.deepEqual(classifyResult({ ...base, issues: ['wrong_show'], description }), { kind: 'wrong_show', errored: false });
  }
});

test('confirmVerdict keeps a flag only when a second look agrees (BRO-6836)', () => {
  const wrong = { kind: 'wrong_show', errored: false };
  const generic = { kind: 'generic_image', errored: false };
  const film = { kind: 'non_theatre_work', errored: false };
  const error = { kind: 'error', errored: true };
  assert.equal(confirmVerdict(wrong, null), null, 'a clean second look drops the flag');
  assert.deepEqual(confirmVerdict(wrong, wrong), wrong);
  assert.deepEqual(confirmVerdict(wrong, error), wrong, 'an outage on the second look never hides wrong art');
  assert.deepEqual(confirmVerdict(wrong, generic), wrong, 'both looks reject it and one names another work');
  assert.deepEqual(confirmVerdict(generic, wrong), wrong);
  assert.deepEqual(confirmVerdict(generic, generic), generic);
  assert.ok(['wrong_show', 'non_theatre_work'].includes(confirmVerdict(wrong, film).kind));
  assert.deepEqual(confirmVerdict(error, null), error);
  assert.equal(confirmVerdict(null, null), null);
});

test('only art of another work raises the alert; generic rows stay in the report (BRO-6836)', () => {
  const generic = { id: 'g', title: 'G', kind: 'generic_image', errored: false };
  const wrong = { id: 'w', title: 'W', kind: 'wrong_show', errored: false };
  assert.equal(buildLiveArtAlert([generic]), null);
  const a = buildLiveArtAlert([generic, wrong]);
  assert.match(a.title, /^1 show/);
  assert.doesNotMatch(a.description, /\(g\)/);
  assert.deepEqual(alertableRows([generic, wrong]).map(r => r.id), ['w']);
  const rep = buildReport([generic, wrong], { totalChecked: 10 });
  assert.equal(rep.flaggedCount, 2);
  assert.equal(rep.alertCount, 1);
});

test('another work is never hidden behind a generic flag, per file or per show (BRO-6836)', () => {
  assert.equal(classifyResult({ match: false, confidence: 'high', issues: ['generic_image', 'wrong_show'] }).kind, 'wrong_show');
  const [row] = collapseRowsByShow([
    { id: 'a', format: 'thumbnail', kind: 'generic_image', errored: false },
    { id: 'a', format: 'poster', kind: 'wrong_show', errored: false },
  ]);
  assert.equal(row.kind, 'wrong_show');
  assert.deepEqual(row.formats, ['thumbnail', 'poster']);
  assert.equal(alertableRows([row]).length, 1);
});

test('sweepProvesClean needs a near error-free sweep that checked every show the alert names (BRO-6836)', () => {
  const ids = (n) => Array.from({ length: n }, (_, i) => `s${i}`);
  const clean = { totalChecked: 800, uncheckedIds: [], flagged: [{ kind: 'generic_image' }] };
  assert.equal(sweepProvesClean(clean), true);
  assert.equal(sweepProvesClean({ ...clean, uncheckedIds: ids(17) }), false, 'too many checks errored');
  assert.equal(sweepProvesClean({ ...clean, uncheckedIds: ['a'] }, { openMembers: ['b'] }), true);
  assert.equal(sweepProvesClean({ ...clean, uncheckedIds: ['a'] }, { openMembers: ['a'] }), false, 'a show the alert names was not checked');
  assert.equal(sweepProvesClean({ ...clean, flagged: [{ kind: 'wrong_show' }] }), false);
  assert.equal(sweepProvesClean({ totalChecked: 0, uncheckedIds: [], flagged: [] }), false);
  const rep = buildReport([{ id: 'g', kind: 'generic_image', errored: false }], { totalChecked: 1, uncheckedIds: ['g'] });
  assert.equal(sweepProvesClean(rep), false, 'a generic thumbnail does not hide its show\'s unchecked poster');
});

test('isReviewedArt matches only the exact show id + file md5 a human confirmed (BRO-6836)', () => {
  const reg = { 'a-show': { abc123: 'thumbnail' } };
  assert.equal(isReviewedArt('a-show', 'abc123', reg), true);
  assert.equal(isReviewedArt('a-show', 'zzz', reg), false, 'a replaced image is audited again');
  assert.equal(isReviewedArt('other', 'abc123', reg), false);
  assert.equal(isReviewedArt('a-show', null, reg), false);
  assert.equal(isReviewedArt('toString', 'abc123', reg), false);
});

test('every reviewed-art entry still points at a real file (stale entries must not linger)', () => {
  const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');
  const imagesPresent = fs.existsSync(path.join(root, 'public', 'images', 'shows'));
  if (process.env.CI) assert.ok(imagesPresent, 'CI checkout must include public/images/shows');
  if (!imagesPresent) return; // local sparse checkout without images
  const { stale, checked } = findStaleReviewedArt(reviewed, root);
  assert.deepEqual(stale, [], `reviewed art no longer served (image replaced? run node scripts/prune-live-art-reviewed.js --write, or re-review the new art)`);
  assert.ok(checked > 0);
});

test('findStaleReviewedArt / pruneReviewedArt drop only replaced art (BRO-8762)', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'live-art-'));
  const dir = path.join(root, 'public', 'images', 'shows', 'a');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'thumbnail.webp'), 'kept');
  fs.mkdirSync(path.join(dir, 'sm'));
  const keptMd5 = require('node:crypto').createHash('md5').update('kept').digest('hex');
  const list = { _comment: 'x', a: { [keptMd5]: 'thumbnail', deadbeefdeadbeefdeadbeefdeadbeef: 'poster' }, gone: { cafebabecafebabecafebabecafebabe: 'hero' } };
  const result = findStaleReviewedArt(list, root);
  assert.equal(result.checked, 3);
  assert.deepEqual(result.stale, [{ id: 'a', md5: 'deadbeefdeadbeefdeadbeefdeadbeef' }, { id: 'gone', md5: 'cafebabecafebabecafebabecafebabe' }]);
  assert.deepEqual(pruneReviewedArt(list, result.stale), { _comment: 'x', a: { [keptMd5]: 'thumbnail' } });
  assert.equal(pruneLooksSafe(result, { root }), false, '2/3 stale means images are missing, not replaced');
  assert.equal(pruneLooksSafe({ stale: [result.stale[0]], checked: 3 }, { root }), true);
  assert.equal(pruneLooksSafe({ stale: [], checked: 0 }, { root: path.join(root, 'nope') }), false, 'no images dir at all');
  const ids = showIdsWithChangedArt(['public/images/shows/a/poster.webp', 'public/images/shows/a/sm/poster.webp', 'public/images/shows/b/thumbnail.jpg', 'data/x.json']);
  assert.deepEqual([...ids].sort(), ['a', 'b']);
  assert.deepEqual(staleForShows(result.stale, ids), [{ id: 'a', md5: 'deadbeefdeadbeefdeadbeefdeadbeef' }], 'gone/ is untouched: its art was not staged');
  fs.rmSync(root, { recursive: true, force: true });
});

test('the image bot prunes replaced reviewed art in the commit that replaces it (BRO-8762)', () => {
  const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');
  const wf = fs.readFileSync(path.join(root, '.github', 'workflows', 'fetch-all-image-formats.yml'), 'utf8');
  const quarantine = wf.indexOf('check-image-aspect.js --staged --quarantine');
  const prune = wf.indexOf('node scripts/prune-live-art-reviewed.js --write --staged');
  const stage = wf.indexOf('git add scripts/lib/live-art-reviewed.json');
  const commit = wf.indexOf('git commit -m "chore: Auto-fetch and archive show images');
  assert.ok(quarantine > 0 && prune > quarantine, 'prune must run after the aspect quarantine restores any rejected replacement');
  assert.ok(stage > prune && commit > stage, 'the pruned allowlist must be staged before the image commit');
});

test('a named show one look still rejects keeps the alert open (BRO-6836)', async () => {
  const { sweepProvesClean: proves } = (await import('node:module')).createRequire(import.meta.url)(process.cwd() + '/scripts/lib/live-art-audit.js');
  const report = { totalChecked: 100, flagged: [], uncheckedIds: [] };
  assert.equal(proves(report, { openMembers: ['a'] }), true);
  assert.equal(proves(report, { openMembers: ['a'], unconfirmedIds: ['a'] }), false);
});

test('a closed show on a critics\' list page is still checked (BRO-10525)', () => {
  const art = { thumbnail: '/t.jpg' };
  const shows = [{ id: 'mass', status: 'closed', images: art }, { id: 'old', status: 'closed', images: art }, { id: 'bare', status: 'closed', images: {} }];
  const alsoIds = collectionShowIds({ collections: { x: { lists: [{ entries: [{ showId: 'mass' }, { title: 'No page' }, { showId: 'bare' }] }] } } });
  assert.deepEqual(selectLiveShows(shows, { alsoIds }).map(s => s.id), ['mass']);
  assert.deepEqual(selectLiveShows(shows), []);
});

test('the weekly sweep asks showsToAudit, which keeps closed listed shows (BRO-10525)', () => {
  const src = require('node:fs').readFileSync(new URL('../audit-live-show-art.js', import.meta.url), 'utf8');
  assert.match(src, /let shows = showsToAudit\([^\n]*, collections,/);
  const shows = [{ id: 'mass', status: 'closed', images: { poster: '/p.jpg' } }, { id: 'old', status: 'closed', images: { poster: '/p.jpg' } }];
  const data = { collections: { x: { lists: [{ entries: [{ showId: 'mass' }] }] } } };
  assert.deepEqual(showsToAudit(shows, data).map(s => s.id), ['mass']);
  assert.deepEqual(showsToAudit(shows, data, { showId: 'old' }), []);
});

test('the weekly sweep covers every closed show once a quarter and keeps re-checking an alerted one (BRO-10530)', () => {
  const { closedIdsForWeek, CLOSED_SHARE_WEEKS } = require('./closed-show-art');
  const art = { poster: '/p.jpg' };
  const shows = Array.from({ length: 400 }, (_, i) => ({ id: `s${i}`, status: i % 10 ? 'closed' : 'open', images: art }));
  const closed = shows.filter(s => s.status === 'closed');
  const monday = Date.UTC(2027, 0, 4, 6, 17);
  const times = new Map();
  for (let w = 0; w < CLOSED_SHARE_WEEKS; w++) {
    const closedIds = closedIdsForWeek(shows, { nowMs: monday + w * 7 * 86400000 });
    assert.ok(closedIds.size < closed.length / 5, `week ${w} took ${closedIds.size} of ${closed.length}`);
    for (const s of showsToAudit(shows, {}, { closedIds })) if (s.status === 'closed') times.set(s.id, (times.get(s.id) || 0) + 1);
  }
  assert.equal(times.size, closed.length, 'every closed show is checked within the quarter');
  assert.ok([...times.values()].every(n => n === 1), 'and only once');
  assert.ok(showsToAudit(shows, {}, { openMembers: ['s1'] }).some(s => s.id === 's1'), 'a show the alert names is checked every week');
  const src = fs.readFileSync(new URL('../audit-live-show-art.js', import.meta.url), 'utf8');
  assert.match(src, /let shows = showsToAudit\([^\n]*closedIds, openMembers/);
});

test('a closed show with another staging\'s picture raises the alert; an unsure or unreadable answer does not (BRO-10530)', () => {
  const { classifyStaging, buildStagingPrompt, otherRuns } = require('./closed-show-art');
  const wrong = classifyStaging('```json\n{"verdict":"wrong-staging","why":"2018 revival"}\n```');
  assert.equal(wrong.kind, 'other_production');
  assert.equal(alertableRows([wrong]).length, 1);
  assert.equal(classifyStaging('{"verdict":"wrong-work","why":"film"}').kind, 'wrong_show');
  assert.equal(classifyStaging('{"verdict":"right"}'), null);
  assert.deepEqual(classifyStaging('{"verdict":"unsure"}'), { kind: 'unsure', errored: false, why: '' });
  for (const bad of ['', 'no', '{}', '{"verdict":"toString"}']) assert.equal(classifyStaging(bad).errored, true);
  const show = { id: 'a', title: 'Evita', venue: 'Broadway Theatre', openingDate: '1979-09-25', cast: [{ name: 'Patti LuPone' }] };
  const runs = otherRuns(show, [show, { id: 'b', title: 'EVITA', venue: 'Marquis Theatre', openingDate: '2012-04-05' }, { id: 'c', title: 'Cats' }]);
  assert.deepEqual(runs, ['Marquis Theatre 2012-04']);
  const prompt = buildStagingPrompt(show, runs);
  for (const part of ['1979-09-25', 'Patti LuPone', 'Marquis Theatre 2012-04']) assert.ok(prompt.includes(part), part);
});

test('a closed show is flagged only by both models, and one already on the alert is cleared only by the stronger one (BRO-10530)', async () => {
  const { judgeStaging } = require('./closed-show-art');
  const wrong = { kind: 'other_production', errored: false }, unsure = { kind: 'unsure', errored: false }, err = { kind: 'error', errored: true };
  const run = async (answers, opts) => {
    const asked = [];
    const out = await judgeStaging(async (n) => { asked.push(n); return answers[n - 1]; }, opts);
    return { ...out, asked: asked.length };
  };
  assert.deepEqual(await run([null]), { row: null, unconfirmed: false, asked: 1 });
  assert.deepEqual(await run([unsure]), { row: null, unconfirmed: false, asked: 1 });
  assert.deepEqual(await run([wrong, wrong]), { row: wrong, unconfirmed: false, asked: 2 });
  assert.deepEqual(await run([wrong, err]), { row: err, unconfirmed: false, asked: 2 });
  for (const second of [null, unsure]) assert.deepEqual(await run([wrong, second]), { row: null, unconfirmed: true, asked: 2 });
  const open = { open: true };
  assert.deepEqual(await run([null, null], open), { row: null, unconfirmed: false, asked: 2 });
  assert.deepEqual(await run([null, unsure], open), { row: null, unconfirmed: true, asked: 2 });
  assert.deepEqual(await run([null, wrong], open), { row: wrong, unconfirmed: false, asked: 2 });
  assert.deepEqual(await run([unsure, err], open), { row: err, unconfirmed: false, asked: 2 });
});

test('the real list pages feed the check with their closed shows (BRO-10525)', () => {
  const ids = collectionShowIds(require('../../data/collections.json'));
  assert.ok(ids.has('mass-off-west-end-2026'));
  assert.ok(ids.size > 100);
});
