// LIVE-DATA-LANE: reads data/reviews.json (untracked core data); data/shows.json (untracked core data); data/audience-buzz.json (untracked core data). Runs in check-corpus-drift.yml, not test.yml's blocking batch (BRO-7101).
// BRO-9928: runs the real roundup generator and checks that every newly opened
// show, on a full card or a compact "Also opened recently" row, carries its
// closing date, and that a show with none gets no line. Closing dates come from
// a temp copy of shows.json, so a live date change cannot flip the test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const repo = path.resolve(import.meta.dirname, '../..');
const WEEK = '2026-12-14';
const hasData = ['shows', 'reviews'].every((f) => fs.existsSync(path.join(repo, `data/${f}.json`)));

function render(edition, closingDate, env = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'newsletter-closing-'));
  try {
    const data = JSON.parse(fs.readFileSync(path.join(repo, 'data/shows.json'), 'utf8'));
    for (const s of data.shows) { s.closingDate = closingDate; delete s.closingExtensions; delete s.closingExtensionCount; }
    fs.writeFileSync(path.join(dir, 'shows.json'), JSON.stringify(data));
    fs.writeFileSync(path.join(dir, 'state.json'), '{"issues":[]}');
    execFileSync(process.execPath, ['scripts/newsletter/generate.mjs', WEEK], {
      cwd: repo, stdio: 'pipe', timeout: 90_000,
      env: { ...process.env, GA4_PROPERTY_ID: '', NEWSLETTER_AI_SUBJECT_DISABLED: '1', NEWSLETTER_EDITION: edition, NEWSLETTER_OUT_DIR: dir,
        NEWSLETTER_STATE_PATH: path.join(dir, 'state.json'), NEWSLETTER_TEST_SHOWS_PATH: path.join(dir, 'shows.json'), ...env },
    });
    return fs.readFileSync(path.join(dir, `A-${WEEK}.html`), 'utf8');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
const count = (html, re) => (html.match(re) || []).length;
const LINE = />Closes Mar(&nbsp;| |\u00a0)20</g;

/** One card up to its own </table>. A show with no poster has the "Image coming soon" box, a table inside the card. */
function cardHtml(rest) {
  let depth = 1;
  for (const m of rest.matchAll(/<(\/?)table\b/g)) {
    depth += m[1] ? -1 : 1;
    if (depth === 0) return rest.slice(0, m.index);
  }
  return rest;
}

test('a card with the no-poster box keeps its closing line', () => {
  assert.equal(cardHtml('<tr><table><td>Image coming soon</td></table>Closes Mar 20</tr></table>next'), '<tr><table><td>Image coming soon</td></table>Closes Mar 20</tr>');
});

for (const edition of ['broadway', 'west-end']) {
  test(`${edition} roundup: every opening shows its closing date`, { skip: !hasData && 'core data not present' }, () => {
    // Catch-up days on, so the compact rows render too.
    const html = render(edition, '2027-03-20', { NEWSLETTER_CATCHUP_DAYS: '21' });
    const cards = html.split('data-show-card="1"').slice(1).map(cardHtml);
    assert.ok(cards.length > 0, 'no cards rendered');
    // Tours print "Tour launched" and carry no closing line on purpose.
    for (const c of cards) assert.equal(count(c, LINE), /Tour launched/.test(c) ? 0 : 1, c.replace(/<[^>]*>/g, ' ').slice(0, 200));
    const compact = html.split(/Also opened recently/i).slice(1).join('');
    // Two shows with one title also print the theatre ("· 14 reviews · Richmond Theatre").
    const rows = count(compact, />Opened [A-Z][a-z]{2} \d+ · \d+ reviews(?: · [^<]+)?</g);
    // The Broadway edition has no compact block in this week.
    if (edition === 'west-end') assert.ok(rows > 0, 'no compact rows rendered');
    assert.equal(count(html, LINE), cards.filter((c) => !/Tour launched/.test(c)).length + rows);
  });
}

test('no closing line when the date is unknown', { skip: !hasData && 'core data not present' }, () => {
  assert.equal(count(render('broadway', null), />(Closes|Closed|Extended through) ?(<|[A-Z][a-z]{2}(&nbsp;| )\d)/g), 0);
});
