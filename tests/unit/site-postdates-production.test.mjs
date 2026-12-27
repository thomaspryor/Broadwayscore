// BRO-9775: undated reviews on sites that launched after the show closed.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { useShowsFixture } = require('../../scripts/lib/shows-json-fixture.js');
const { evaluateSiteLaunchGuard: ev } = require('../../scripts/lib/site-launch-guard.js');
const TM = 'https://www.theatermania.com/off-broadway/news/review-hms-pinafore-new-york-gilbert-and-sullivan_94717.html/';
const pinafore = { id: 'hms-pinafore-1976', title: 'H.M.S. Pinafore', openingDate: '1976-05-16', closingDate: '1976-05-23', status: 'closed' };
// The flagger's libraries read shows.json themselves; point them (and the child process) at this fixture.
process.on('exit', useShowsFixture([pinafore]));

test('flags only a site that launched after the closing year', () => {
  assert.equal(ev({ url: TM, show: pinafore }).flag, true);
  assert.equal(ev({ url: TM, show: { ...pinafore, closingDate: '1999-02-01' } }).flag, false, 'same year abstains');
  assert.equal(ev({ url: 'https://www.nytimes.com/1976/05/17/x.html', show: pinafore }).flag, false, 'back catalogue');
  assert.equal(ev({ url: TM, show: { ...pinafore, closingDate: null } }).flag, false, 'still running');
  assert.equal(ev({ url: TM, show: { ...pinafore, priorRuns: [{ openingDate: '2005-01-01' }] } }).flag, false);
  const twilight = { closingDate: '1994-06-19' };
  assert.equal(ev({ url: 'https://www.timeout.com/newyork/theater/twilight-review', show: twilight }).flag, true);
  assert.equal(ev({ url: 'https://www.timeout.com/london/theatre/twilight-review', show: twilight }).flag, false, 'London magazine predates the web');
  assert.equal(ev({ url: 'not a url', show: pinafore }).flag, false);
});

test('the flagger stamps the undated file and leaves a human clear alone', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'site-launch-'));
  try {
    const texts = path.join(dir, 'rt', pinafore.id);
    fs.mkdirSync(texts, { recursive: true });
    fs.writeFileSync(path.join(dir, 'fixture-shows-list.json'), JSON.stringify({ shows: [pinafore] }));
    const base = { showId: pinafore.id, outletId: 'theatermania', outlet: 'TheaterMania', criticName: 'Zachary Stewart', url: TM, fullText: 'The company returns for the holiday season.' };
    fs.writeFileSync(path.join(texts, 'theatermania--zachary-stewart.json'), JSON.stringify(base));
    fs.writeFileSync(path.join(texts, 'theatermania--cleared.json'), JSON.stringify({ ...base, wrongProductionManualClear: true }));
    execFileSync('node', [fileURLToPath(new URL('../../scripts/flag-wrong-production-by-date.js', import.meta.url)), '--apply'], { env: { ...process.env, REVIEW_TEXTS_DIR: path.join(dir, 'rt'), SHOWS_PATH: path.join(dir, 'fixture-shows-list.json') }, stdio: 'pipe' });
    const read = (f) => JSON.parse(fs.readFileSync(path.join(texts, f), 'utf8'));
    assert.equal(read('theatermania--zachary-stewart.json').wrongProduction, true);
    assert.equal(read('theatermania--zachary-stewart.json').wrongProductionReason, 'site-postdates-production');
    assert.notEqual(read('theatermania--cleared.json').wrongProduction, true);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
