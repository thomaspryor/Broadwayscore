/**
 * BRO-9116 Round 2: the app's Profitability feed (src/lib/mobile-biz.ts).
 * Calls the real builder (CLAUDE.md rule 15) on fixture rows: no data files are read.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  buildBizMobile, recoupedNote, approachingNote, belowBreakEvenNote, closingWatchNote, openShowNote, weeklyMoney,
  BIZ_MOBILE_VERSION, type BizRowOf,
} from '../../src/lib/mobile-biz';
import type { RowShow } from '../../src/lib/mobile-collections';

const rowOf: BizRowOf = (s, note, i) => [s.id, s.title, i < 1 ? 'img' : null, null, note];
const show = (id: string): RowShow => ({ id, title: id.toUpperCase(), status: 'open' } as RowShow);
const capit = { capitalization: 12_500_000, capitalizationIsEstimate: false, capitalizationIsMaximum: false };
const recoup = (slug: string, o: object = {}) => ({ slug, title: slug, season: '2024-25', weeksToRecoup: 55, weeksIsEstimate: false, weeksEstimateNote: null, reportedAfterClosing: false, fromCommercialRun: false, ...capit, ...o }) as never;

test('weeklyMoney: thousands and millions', () => {
  assert.equal(weeklyMoney(634_000), '$634K');
  assert.equal(weeklyMoney(1_100_000), '$1.1M');
  assert.equal(weeklyMoney(2_000_000), '$2M');
});

test('recoupedNote: weeks, estimate, after closing, no capitalization', () => {
  assert.equal(recoupedNote(recoup('a')), 'Recouped in 55 weeks · $12.5M capitalization');
  assert.equal(recoupedNote(recoup('a', { weeksIsEstimate: true })), 'Recouped in ~55 weeks · $12.5M capitalization');
  assert.equal(recoupedNote(recoup('a', { reportedAfterClosing: true, weeksToRecoup: null })), 'Recouped after closing · $12.5M capitalization');
  assert.equal(recoupedNote(recoup('a', { capitalization: null })), 'Recouped in 55 weeks');
  assert.equal(recoupedNote(recoup('a', { capitalizationIsEstimate: true })), 'Recouped in 55 weeks · ~$12.5M capitalization');
});

test('approaching, break-even and open-show notes', () => {
  assert.match(approachingNote({ slug: 'a', title: 'a', season: 's', ...capit, modelRecoupmentPct: [60, 72, 85], trend: 'improving', weeklyGross: null } as never)!, /^~\d+% recouped \(est\.\) · grosses up$/);
  assert.equal(belowBreakEvenNote({ avgWeeklyGross: 634_000, breakEven: 733_000 }), 'Grossing $634K/wk vs ~$733K break-even');
  assert.equal(closingWatchNote({ avgWeeklyGross: 779_000, breakEven: 860_000, weeksBelowBreakEven: 1 } as never), 'Grossing $779K/wk vs ~$860K break-even · 1 wk under break-even');
  assert.equal(closingWatchNote({ avgWeeklyGross: 779_000, breakEven: 860_000, weeksBelowBreakEven: 3 } as never), 'Grossing $779K/wk vs ~$860K break-even · 3 wks under break-even');
  assert.equal(openShowNote({ designation: 'Nonprofit', capitalization: null, capitalizationIsEstimate: false, capitalizationIsMaximum: false } as never), 'Nonprofit');
});

test('buildBizMobile: sections in order, empty ones dropped, unknown shows dropped, closing-watch shows not repeated as struggling', () => {
  const feed = buildBizMobile({
    generatedAt: 'G',
    headline: { productions: 3, recouped: 1, disclosedCapitalization: 1, disclosedCount: 1 },
    freshness: 'Box office through week ending Dec 6, 2026',
    seasonPanel: { season: '', scoreboard: null, box: null },
    recouped: [recoup('a'), recoup('ghost')],
    approaching: [],
    closingWatch: [{ slug: 'b', avgWeeklyGross: 1, breakEven: 2, weeksBelowBreakEven: 0 } as never],
    atRisk: [{ slug: 'b', avgWeeklyGross: 1, breakEven: 2 } as never, { slug: 'c', avgWeeklyGross: 1, breakEven: 2, closingDate: null } as never, { slug: 'd', avgWeeklyGross: 1, breakEven: 2, closingDate: '2027-01-10' } as never],
    allOpen: [{ slug: 'c', title: 'Zed', designation: 'TBD', ...capit } as never, { slug: 'a', title: 'Alpha', designation: 'Recouped', ...capit } as never],
    showOf: (slug) => (slug === 'ghost' ? null : show(slug)),
    rowOf,
  });
  assert.equal(feed.v, BIZ_MOBILE_VERSION);
  assert.equal(feed.path, '/biz');
  assert.deepEqual(feed.sections.map((s) => s.id), ['recouped', 'closing-watch', 'closing-before-recouping', 'at-risk', 'all-open']);
  assert.deepEqual(feed.sections[0].rows.map((r) => r[0]), ['a']);
  assert.deepEqual(feed.sections[2].rows.map((r) => r[0]), ['d'], 'an announced closing is listed apart, as on /biz');
  assert.deepEqual(feed.sections[3].rows.map((r) => r[0]), ['c']);
  assert.deepEqual(feed.sections[4].rows.map((r) => r[1]), ['A', 'C'], 'all-open sorts by title (Alpha, Zed)');
  // Every section title is a heading on the web page (BRO-9571: the app said "Struggling").
  const page = readFileSync('src/app/biz/page.tsx', 'utf8');
  for (const sec of feed.sections) assert.match(page, new RegExp(`^\\s*${sec.title}\\s*$`, 'm'), sec.title);
  assert.equal(feed.sections[0].rows[0][2], 'img', 'the image budget counts from the top of the file');
  assert.equal(feed.sections[1].rows[0][2], null);
});
