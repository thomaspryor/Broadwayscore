/**
 * BRO-9111: the app's detail files carry the show page's FAQ (`fq`) and Cast
 * Updates (`cu`), computed by the website's own code. These tests call the
 * real exported functions (CLAUDE.md rule 15): the display rules the card and
 * the app share, and the FAQ extras gate page.tsx and the generator share.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  castUpdatesForDisplay, castEventLabel, castEventDateParts, castHistoryDateText, castShownRole, sortCastEvents,
  CAST_UPDATES_INITIAL_COUNT,
} from '../../src/lib/cast-updates-display';
import { getShowFAQExtras } from '../../src/lib/seo';
import type { AudienceBuzzData, CastEvent, ShowLotteryRush } from '../../src/lib/data-types';

const ev = (over: Partial<CastEvent>): CastEvent => ({ type: 'note', name: 'A', role: 'R', ...over });

test('closed shows list no upcoming events but keep history', () => {
  const changes = { upcoming: [ev({ type: 'arrival' })], history: [{ name: 'B', role: 'Q', since: '2025-01-02' }] };
  const open = castUpdatesForDisplay(changes, 'open');
  assert.equal(open?.upcoming.length, 1);
  const closed = castUpdatesForDisplay(changes, 'closed');
  assert.equal(closed?.upcoming.length, 0);
  assert.equal(closed?.history.length, 1);
  assert.equal(castUpdatesForDisplay({ upcoming: [ev({})] }, 'closed'), null);
  assert.equal(castUpdatesForDisplay({}, 'open'), null);
});

test('events sort closure, departure, arrival, absence, note; dated first', () => {
  const sorted = sortCastEvents([
    ev({ type: 'note', name: 'n' }),
    ev({ type: 'arrival', name: 'a2', date: '2026-05-02' }),
    ev({ type: 'arrival', name: 'a0' }),
    ev({ type: 'arrival', name: 'a1', date: '2026-05-01' }),
    ev({ type: 'closure', name: 'c' }),
    ev({ type: 'departure', name: 'd' }),
  ]);
  assert.deepEqual(sorted.map(e => e.name), ['c', 'd', 'a1', 'a2', 'a0', 'n']);
  assert.equal(CAST_UPDATES_INITIAL_COUNT, 3);
});

test('labels, dates and roles read like the web card', () => {
  assert.equal(castEventLabel(ev({ type: 'arrival' })), 'Joining');
  assert.equal(castEventLabel(ev({ type: 'arrival', endDate: '2026-06-01' })), 'Joining (Limited)');
  assert.equal(castEventLabel(ev({ type: 'absence' })), 'Out');
  assert.equal(castEventLabel(ev({ type: 'closure' })), 'Show closes');
  assert.deepEqual(castEventDateParts(ev({ date: '2026-05-11' })), ['May 11, 2026']);
  assert.deepEqual(castEventDateParts(ev({ date: '2026-05-11', endDate: '2026-06-01' })), ['May 11, 2026 – Jun 1, 2026']);
  assert.deepEqual(castEventDateParts(ev({ dates: ['2026-05-12', '2026-05-11', '2026-05-20'] })), ['May 11–12, 2026, May 20, 2026']);
  assert.equal(castHistoryDateText({ name: 'x', role: 'y', since: '2025-09-16', until: '2026-04-19' }), 'Sep 16, 2025 – Apr 19, 2026');
  assert.equal(castHistoryDateText({ name: 'x', role: 'y', until: '2026-04-19' }), 'Through Apr 19, 2026');
  assert.equal(castHistoryDateText({ name: 'x', role: 'y', since: '2025-09-16' }), 'Since Sep 16, 2025');
  assert.equal(castHistoryDateText({ name: 'x', role: 'y' }), null);
  assert.equal(castShownRole('Unknown'), null);
  assert.equal(castShownRole('Janet'), 'Janet');
});

test('FAQ extras: audience only when the page shows the audience tile', () => {
  const buzz = { combinedScore: 85, sources: { showScore: { score: 86, reviewCount: 1200 } } } as unknown as AudienceBuzzData;
  const thin = { combinedScore: 85, sources: { showScore: { score: 86, reviewCount: 2 } } } as unknown as AudienceBuzzData;
  const lr = { lottery: null, rush: null, standingRoom: null } as ShowLotteryRush;
  assert.equal(getShowFAQExtras(false, buzz, lr).audience, buzz);
  assert.equal(getShowFAQExtras(true, buzz, lr).audience, null);
  assert.equal(getShowFAQExtras(false, thin, lr).audience, null);
  assert.equal(getShowFAQExtras(false, undefined, undefined).lotteryRush, null);
  assert.equal(getShowFAQExtras(false, buzz, lr).lotteryRush, lr);
});
