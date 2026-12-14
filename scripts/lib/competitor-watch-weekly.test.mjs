// BRO-9031: weekly competitor watch, delivered inside the Monday traffic email (moved from the retired growth brief, BRO-9305).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { loadCompetitorSection, competitorHtml, MAX_SHOWN } = require('./competitor-watch-section.js');
const { buildHtml } = require('./traffic-report-email.js');
const { carryForwardSnapshot } = require('../competitor-watch.js');
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');

const { makeTmpDir } = require('./tmpdir-for-tests.js');
const tmp = () => makeTmpDir(after, 'cww-');
const write = (dir, obj) => { const p = path.join(dir, 'report.json'); fs.writeFileSync(p, JSON.stringify(obj)); return p; };
const page = (extra = {}) => ({ slug: 'a', competitor: 'Show-Score', ...extra });

test('section is off when no path is given, and says so when the report is missing or stale', () => {
  assert.equal(loadCompetitorSection(null), null);
  assert.equal(competitorHtml(null), '');
  const missing = loadCompetitorSection('/nonexistent/report.json');
  assert.match(competitorHtml(missing), /competitor check failed this week: the check did not run/);
  const d = tmp();
  const stale = write(d, { runAt: new Date(Date.now() - 5 * 86400000).toISOString(), pages: [] });
  assert.match(competitorHtml(loadCompetitorSection(stale)), /out of date/);
});

test('quiet week is one line; failed analysis and all-pages-errored say failed', () => {
  const quiet = competitorHtml({ runAt: 'x', pages: [page()], analysis: { changes: [] } });
  assert.match(quiet, /No meaningful competitor changes this week\./);
  assert.match(competitorHtml({ pages: [page()], analysis: { changes: [], failed: true } }), /summary step did not work/);
  assert.match(competitorHtml({ pages: [page({ error: 'x' }), page({ error: 'y' })], analysis: { changes: [] } }), /no competitor page could be compared/);
  assert.match(competitorHtml({ pages: [page({ error: 'x' }), page()], analysis: { changes: [] } }), /1 of 2 competitor pages could not be checked/);
});

test('real changes render escaped, guesses are labelled, list is capped', () => {
  const change = { competitor: 'Show-Score', page: 'home', observed: 'Added "London" <b>tab</b>', inferred: 'expanding to West End', confidence: 'medium', implication: 'watch West End' };
  const html = competitorHtml({ pages: [page()], analysis: { changes: [change] } });
  assert.match(html, /<h2[^>]*>Competitors<\/h2>/);
  assert.ok(html.includes('&lt;b&gt;tab&lt;/b&gt;'), 'observed text is escaped');
  assert.ok(!html.includes('<b>tab</b>'));
  assert.match(html, /Possible reason \(a guess, medium confidence\)/);
  const many = competitorHtml({ pages: [page()], analysis: { changes: Array.from({ length: MAX_SHOWN + 3 }, () => change) } });
  assert.equal((many.match(/<li /g) || []).length, MAX_SHOWN);
  assert.match(many, /3 more change\(s\) not shown/);
});

test('buildHtml without competitors is unchanged (traffic email path)', () => {
  const a = buildHtml('# T\nbody', {});
  const b = buildHtml('# T\nbody', { competitors: undefined });
  assert.equal(a, b);
  assert.ok(!a.includes('Competitors'));
  assert.ok(buildHtml('# T\nbody', { competitors: { error: 'the check did not run' } }).includes('Competitors'));
});

test('a failed page keeps last week\'s snapshot as next week\'s baseline', () => {
  const d = tmp();
  fs.mkdirSync(path.join(d, 'snapshots'));
  const fresh = { headings: ['x'], capturedAt: new Date(Date.now() - 7 * 864e5).toISOString() };
  fs.writeFileSync(path.join(d, 'snapshots', 'show-score-home.json'), JSON.stringify(fresh));
  assert.deepEqual(carryForwardSnapshot(d, 'show-score-home'), fresh);
  assert.equal(carryForwardSnapshot(d, 'missing'), null);
  assert.equal(carryForwardSnapshot('wayback:20261201', 'show-score-home'), null);
});

test('traffic email workflow: the watch is its own advisory job and can never block the send (BRO-9305)', () => {
  const yml = fs.readFileSync(path.join(ROOT, '.github/workflows/analyze-traffic-sources.yml'), 'utf8');
  const job = yml.slice(yml.indexOf('\n  competitors:'), yml.indexOf('\n  analyze:'));
  assert.ok(job.length > 100, 'competitors job exists before the analyze job');
  assert.match(job, /\n    continue-on-error: true/, 'job-level continue-on-error');
  assert.ok(!job.includes('name: competitor-watch-snapshots'), 'the watch job never moves the baseline itself');
  assert.match(job, /name: competitor-snapshots-pending-\$\{\{ github\.run_id \}\}/, 'snapshots parked for the email job');
  assert.match(job, /head_branch == "main"/, 'baseline lookup ignores other branches');
  const analyze = yml.slice(yml.indexOf('\n  analyze:'), yml.indexOf('\n  email:'));
  assert.doesNotMatch(analyze, /needs: \[[^\]]*competitors/, 'the numbers never wait for the competitor watch');
  const email = yml.slice(yml.indexOf('\n  email:'));
  assert.match(email, /needs: \[gate, analyze, competitors\]/);
  assert.match(email, /if: always\(\) && needs\.gate\.result == 'success' && needs\.gate\.outputs\.skip != 'true'/, 'a failed watch never skips the email');
  assert.match(email, /--competitors=traffic-analysis\/competitor\/report\.json/, 'the email reads the report');
  const get = email.slice(email.indexOf('- name: Get the competitor report'), email.indexOf('- name: Build the search'));
  assert.match(get, /continue-on-error: true/, 'a missing report never fails the send');
  // The baseline moves only after the owner's email really went out, the numbers run was green, and it was not a preview.
  const send = email.indexOf('- name: Email the report to the owner');
  const keep = email.indexOf('name: competitor-watch-snapshots');
  assert.ok(keep > send, "next week's baseline is uploaded after the send");
  const decide = email.slice(email.indexOf('- name: Decide whether the competitor baseline moves'), keep);
  assert.match(decide, /steps\.email\.outcome == 'success'/, 'only a real send');
  assert.match(decide, /needs\.analyze\.result == 'success'/, 'a red numbers run is redispatched; promoting would lose the week');
  assert.match(decide, /inputs\.preview != 'true'/, "schedule runs have no inputs, so the test is != 'true'");
  assert.match(decide, /analysis\.failed/, "a broken summary keeps last week's baseline");
  assert.match(fs.readFileSync(path.join(ROOT, 'scripts/email-traffic-report.js'), 'utf8'), /process\.exit\(1\)/, 'a failed send turns the email step red');
});

test('a week where pages only started tracking never reads as quiet', () => {
  const all = competitorHtml({ pages: [page({ baselineStarted: true, rawChanges: 0 }), page({ baselineStarted: true, rawChanges: 0 })], analysis: { changes: [] } });
  assert.match(all, /Competitor tracking started this week \(2 pages\)/);
  assert.ok(!all.includes('No meaningful'));
  const some = competitorHtml({ pages: [page({ baselineStarted: true }), page()], analysis: { changes: [] } });
  assert.match(some, /No meaningful competitor changes this week\. 1 competitor page started tracking/);
});

test('a comparison against an old copy says the changes may be older than a week', () => {
  const now = Date.parse('2026-12-14T16:00:00Z');
  const carried = competitorHtml({ pages: [page({ baselineCapturedAt: '2026-11-20T16:00:00Z' })], analysis: { changes: [] } }, now);
  assert.match(carried, /Compared with an older copy for Show-Score/);
  const wayback = competitorHtml({ pages: [page({ baselineTimestamp: '20261101120000' })], analysis: { changes: [] } }, now);
  assert.match(wayback, /older copy/);
  const weekOld = competitorHtml({ pages: [page({ baselineCapturedAt: '2026-12-07T16:00:00Z' })], analysis: { changes: [] } }, now);
  assert.ok(!weekOld.includes('older copy'));
  // two pages of one competitor name it once (live run 48193909251 printed "Show-Score, Show-Score")
  const twoPages = competitorHtml({ pages: [page({ slug: 'a', baselineTimestamp: '20261101120000' }), page({ slug: 'b', baselineTimestamp: '20261101120000' })], analysis: { changes: [] } }, now);
  assert.match(twoPages, /older copy for Show-Score, so/);
});

test('a page with no baseline starts one instead of failing every week (source guard)', () => {
  const src = fs.readFileSync(path.join(ROOT, 'scripts/competitor-watch.js'), 'utf8');
  assert.ok(!src.includes("throw new Error('no Wayback copy')"), 'no-copy pages bootstrap, not error');
  assert.match(src, /baselineStarted = true/);
});

test('a carried snapshot older than four weeks is dropped', () => {
  const d = tmp();
  fs.mkdirSync(path.join(d, 'snapshots'));
  fs.writeFileSync(path.join(d, 'snapshots', 'old.json'), JSON.stringify({ capturedAt: new Date(Date.now() - 40 * 864e5).toISOString() }));
  fs.writeFileSync(path.join(d, 'snapshots', 'new.json'), JSON.stringify({ capturedAt: new Date(Date.now() - 7 * 864e5).toISOString() }));
  fs.writeFileSync(path.join(d, 'snapshots', 'undated.json'), JSON.stringify({ headings: ['x'] }));
  fs.writeFileSync(path.join(d, 'snapshots', 'baddate.json'), JSON.stringify({ capturedAt: 'not a date' }));
  assert.equal(carryForwardSnapshot(d, 'old'), null);
  assert.ok(carryForwardSnapshot(d, 'new'));
  assert.equal(carryForwardSnapshot(d, 'undated'), null, 'an undated copy could be any age');
  assert.equal(carryForwardSnapshot(d, 'baddate'), null);
});
