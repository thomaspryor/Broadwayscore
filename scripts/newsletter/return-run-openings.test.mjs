// LIVE-DATA-LANE: runs the real generator, which also reads data/audience-buzz.json, data/critic-consensus.json (untracked core data) and data/audit/score-public-since.json. Runs in check-corpus-drift.yml, not the blocking batch.
// BRO-10186: the Dec 21 2026 email announced Degenerates as "Opened Tue Dec 15".
// It was the fall run coming back to the same theatre. Runs the real generator
// on fixtures: the return says Reopened everywhere, the new show still says
// Opened, and a transfer to a different theatre stays an opening.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const WEEK = '2026-08-24';
const show = (id, title, openingDate, extra) => ({ id, slug: id, title, category: 'off-broadway', status: 'open', type: 'play', openingDate, venue: `${title} Theatre`, ...extra });
const RETURN = show('fx-return', 'Fixture Return', '2026-08-25', { venue: 'Fixture Horizons', priorRuns: [{ venue: 'Fixture Horizons', openingDate: '2026-05-01', closingDate: '2026-06-20' }] });
const TRANSFER = show('fx-transfer', 'Fixture Transfer', '2026-08-26', { priorRuns: [{ venue: 'Somewhere Else', openingDate: '2026-05-01', closingDate: '2026-06-20' }] });
const OUTLETS = [['nytimes', 'The New York Times'], ['vulture', 'Vulture'], ['variety', 'Variety'], ['theatermania', 'TheaterMania'], ['timeout', 'Time Out']];

function generate(shows, edition = 'broadway') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'return-run-openings-'));
  try {
    const at = (f) => path.join(dir, f);
    fs.writeFileSync(at('shows.json'), JSON.stringify({ shows }));
    fs.writeFileSync(at('reviews.json'), JSON.stringify({
      reviews: shows.flatMap((s) => OUTLETS.map(([outletId, outlet], i) => ({ showId: s.id, outletId, outlet, critic: `Critic ${i}`, assignedScore: 85, publishDate: '2026-08-27', tier: 1 }))),
    }));
    fs.writeFileSync(at('state.json'), JSON.stringify({ issues: [] }));
    fs.mkdirSync(at('slim'));
    for (const s of shows) fs.writeFileSync(path.join(dir, 'slim', `${s.id}.json`), JSON.stringify({ cs: 85, rc: 5 }));
    execFileSync('node', [path.join(repoRoot, 'scripts/newsletter/generate.mjs'), WEEK], {
      cwd: repoRoot,
      env: { ...process.env, GA4_PROPERTY_ID: '', NEWSLETTER_AI_SUBJECT_DISABLED: '1', NEWSLETTER_EDITION: edition, NEWSLETTER_OUT_DIR: dir, NEWSLETTER_STATE_PATH: at('state.json'), NEWSLETTER_TEST_SHOWS_PATH: at('shows.json'), NEWSLETTER_TEST_REVIEWS_PATH: at('reviews.json'), NEWSLETTER_TEST_COMPOSITES_DIR: at('slim') },
      stdio: 'pipe',
      timeout: 60_000,
    });
    const text = fs.readFileSync(at(`A-${WEEK}.html`), 'utf8').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
    const meta = JSON.parse(fs.readFileSync(at(`A-${WEEK}.meta.json`), 'utf8'));
    return { text, meta };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('a run back at the same theatre says Reopened in the heading, card, subject and opening paragraph', () => {
  const { text, meta } = generate([RETURN]);
  assert.match(text, /Reopened Off-Broadway/);
  assert.match(text, /Reopened \w+,? Aug 25/);
  assert.doesNotMatch(text, /\bOpened\b/);
  assert.doesNotMatch(`${meta.subject} ${meta.lede}`, /\b(opens|opened)\b/i);
  assert.ok(`${meta.subject} ${meta.lede}`.includes('Fixture Return'), 'the return still gets named');
});

test('a return beside a new show is not counted as a second opening', () => {
  const { text, meta } = generate([RETURN, TRANSFER]);
  assert.match(text, /Reopened \w+,? Aug 25/);
  assert.match(text, /Opened \w+,? Aug 26/);
  assert.match(meta.subject, /^Fixture Return reopens /);
  assert.doesNotMatch(meta.subject, /zero|other show/);
  assert.doesNotMatch(`${meta.subject} ${meta.lede}`, /\btwo (new )?(shows|openings|productions)|Fixture Return[^.]{0,40}\bopen(s|ed)\b/i);
});

test('a London return says reopens in the West End email', () => {
  const { text, meta } = generate([{ ...RETURN, category: 'west-end' }], 'west-end');
  assert.match(text, /Reopened \w+,? Aug 25/);
  assert.doesNotMatch(`${meta.subject} ${meta.lede}`, /\b(opens|opened)\b/i);
});

test('a transfer to a different theatre is still an opening', () => {
  const { text } = generate([TRANSFER]);
  assert.match(text, /Opened Off-Broadway/);
  assert.match(text, /Opened \w+,? Aug 26/);
  assert.doesNotMatch(text, /Reopened/i);
});

// 2026-12-29: Tim and Scrooge (Dec 21 to 27) led the draft until its status
// flipped to closed, then vanished; the previous week's shows led instead.
test('a run that opened and closed this week keeps its card, above last week\'s catch-ups', () => {
  const SHORT = show('fx-short', 'Fixture Short', '2026-08-25', { status: 'closed', closingDate: '2026-08-30' });
  const CATCHUP = show('fx-catchup', 'Fixture Catchup', '2026-08-19');
  const GONE = show('fx-gone', 'Fixture Gone', '2026-08-18', { status: 'closed', closingDate: '2026-08-22' });
  const { text } = generate([CATCHUP, GONE, SHORT]);
  const body = text.slice(text.indexOf('Opened Off-Broadway'));
  assert.match(body, /Fixture Short[\s\S]*Fixture Catchup/);
  assert.doesNotMatch(body, /Fixture Gone/);
  assert.match(body, /Closed (&nbsp;)?Aug(&nbsp;| )30/, 'a finished run is not still closing');
});

// The Choir of Man came back at a new theatre. Its committed `reopened` row must
// hold in any week and either edition, not only the issue it was written for.
test('a show on the reopened list says Reopened at a different theatre, in any week and both emails', () => {
  const CHOIR = show('the-choir-of-man-marble-arch-off-west-end-2026', 'Fixture Choir', '2026-08-25', { category: 'off-west-end', isRevival: true, priorRuns: TRANSFER.priorRuns });
  for (const edition of ['west-end', 'broadway']) {
    const { text } = generate([CHOIR, TRANSFER], edition);
    assert.match(text, /Fixture Choir[\s\S]{0,200}Reopened \w+,? Aug 25/, edition);
    assert.doesNotMatch(text, /Fixture Choir[\s\S]{0,60}Revival/i, edition);
  }
});
