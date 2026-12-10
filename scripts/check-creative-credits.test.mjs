import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { checkCredits, normName } = require('./check-creative-credits.js');

const violetCopy = { creativeTeam: [{ name: 'Alex Timbers', role: 'Director' }, { name: 'Jeanine Tesori', role: 'Composer' }, { name: 'Brian Crawley', role: 'Book Writer' }] };
const fixed = { creativeTeam: [{ name: 'Alex Timbers', role: 'Director' }, { name: 'Warren Leight', role: 'Book' }, { name: 'Isaac Oliver', role: 'Book' }] };

test('normName maps hyphens to spaces and lowercases', () => {
  assert.equal(normName('Jeanine-Tesori'), 'jeanine tesori');
});

test('fails while a wrong writer is still credited (BRO-9119)', () => {
  const r = checkCredits(violetCopy, { absent: ['jeanine-tesori', 'brian-crawley'], present: ['warren-leight'] });
  assert.equal(r.ok, false);
  assert.deepEqual(r.problems, ['still credited: jeanine tesori', 'still credited: brian crawley', 'not credited: warren leight']);
});

test('passes once the verified team replaces it', () => {
  assert.equal(checkCredits(fixed, { absent: ['jeanine-tesori', 'brian-crawley'], present: ['warren-leight', 'isaac-oliver'] }).ok, true);
});

test('a show with no creativeTeam fails a --present check', () => {
  assert.equal(checkCredits({}, { present: ['alex-timbers'] }).ok, false);
});

// BRO-9119 Done gate: data/shows.json is gitignored, so the gate's fresh
// origin/main checkout has none and the check died on ENOENT. loadShows must
// fall back to the tracked mobile feed with the full team.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const { loadShows } = require('./check-creative-credits.js');

function tmpRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ccc-'));
  fs.mkdirSync(path.join(root, 'public', 'data'), { recursive: true });
  fs.writeFileSync(path.join(root, 'public', 'data', 'mobile-shows.json'), JSON.stringify({ shows: [
    { id: 'jit', ct: [{ n: 'Warren Leight', r: 'Book' }, { n: 'Jeanine Tesori', r: 'Composer' }] },
  ] }));
  return root;
}

test('loadShows falls back to the tracked mobile feed when data/shows.json is absent', () => {
  const root = tmpRoot();
  const { shows, source } = loadShows(root);
  assert.match(source, /mobile-shows\.json/);
  const show = shows.find((s) => s.id === 'jit');
  assert.deepEqual(show.creativeTeam, [{ name: 'Warren Leight', role: 'Book' }, { name: 'Jeanine Tesori', role: 'Composer' }]);
  // --absent is not vacuous on the feed: a wrong writer still fails.
  assert.equal(checkCredits(show, { absent: ['jeanine-tesori'] }).ok, false);
});

test('loadShows prefers data/shows.json when it exists', () => {
  const root = tmpRoot();
  fs.mkdirSync(path.join(root, 'data'));
  fs.writeFileSync(path.join(root, 'data', 'shows.json'), JSON.stringify({ shows: [{ id: 'jit', creativeTeam: [{ name: 'Isaac Oliver', role: 'Book' }] }] }));
  const { shows, source } = loadShows(root);
  assert.equal(source, 'data/shows.json');
  assert.equal(shows[0].creativeTeam[0].name, 'Isaac Oliver');
});

const { feedUnusableReason } = require('./check-creative-credits.js');
const now = new Date('2026-12-10T12:00:00Z');
test('feed fallback fails closed when stale, undated, or missing the team', () => {
  const show = { id: 'jit', creativeTeam: [{ name: 'Warren Leight', role: 'Book' }] };
  assert.equal(feedUnusableReason(show, '2026-12-10T07:00:00Z', now), null);
  assert.match(feedUnusableReason(show, '2026-12-01T07:00:00Z', now), /days old/);
  assert.match(feedUnusableReason(show, null, now), /no valid _ts/);
  assert.match(feedUnusableReason({ id: 'jit', creativeTeam: null }, '2026-12-10T07:00:00Z', now), /no creative team/);
});
test('loadShows maps a show with no ct to a null team, not an empty one', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ccc-'));
  fs.mkdirSync(path.join(root, 'public', 'data'), { recursive: true });
  fs.writeFileSync(path.join(root, 'public', 'data', 'mobile-shows.json'), JSON.stringify({ _ts: '2026-12-10T07:00:00Z', shows: [{ id: 'x' }] }));
  const { shows, feedTs } = loadShows(root);
  assert.equal(shows[0].creativeTeam, null);
  assert.equal(feedTs, '2026-12-10T07:00:00Z');
});
