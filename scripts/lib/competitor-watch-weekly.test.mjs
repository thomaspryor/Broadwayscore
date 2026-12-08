// BRO-9031: weekly competitor watch, delivered inside the Monday growth brief.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { loadCompetitorSection, competitorHtml, MAX_SHOWN } = require('./competitor-watch-section.js');
const { buildHtml } = require('./traffic-report-email.js');
const { carryForwardSnapshot } = require('../competitor-watch.js');
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cww-'));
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
  fs.writeFileSync(path.join(d, 'snapshots', 'show-score-home.json'), JSON.stringify({ headings: ['x'] }));
  assert.deepEqual(carryForwardSnapshot(d, 'show-score-home'), { headings: ['x'] });
  assert.equal(carryForwardSnapshot(d, 'missing'), null);
  assert.equal(carryForwardSnapshot('wayback:20261201', 'show-score-home'), null);
});

test('growth brief workflow: the watch is its own advisory job and can never block the send', () => {
  const yml = fs.readFileSync(path.join(ROOT, '.github/workflows/weekly-growth-brief.yml'), 'utf8');
  const job = yml.slice(yml.indexOf('\n  competitors:'), yml.indexOf('\n  brief:'));
  assert.ok(job.length > 100, 'competitors job exists before the brief job');
  assert.match(job, /\n    continue-on-error: true/, 'job-level continue-on-error');
  assert.match(job, /name: competitor-watch-snapshots/, 'snapshots kept for next week');
  assert.match(job, /if: always\(\) && inputs\.send != 'false' && inputs\.to == ''/, 'only a real send moves the baseline');
  const brief = yml.slice(yml.indexOf('\n  brief:'));
  assert.match(brief, /needs: \[gate, competitors\]/);
  assert.match(brief, /if: always\(\) && needs\.gate\.result == 'success' && needs\.gate\.outputs\.skip != 'true'/, 'a failed watch never skips the brief');
  assert.match(brief, /--competitors=growth-brief\/competitor\/report\.json/, 'brief reads the report');
  const get = brief.slice(brief.indexOf('- name: Get the competitor report'), brief.indexOf('- name: Build and send the brief'));
  assert.match(get, /continue-on-error: true/, 'a missing report never fails the send');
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
  assert.equal(carryForwardSnapshot(d, 'old'), null);
  assert.ok(carryForwardSnapshot(d, 'new'));
});
