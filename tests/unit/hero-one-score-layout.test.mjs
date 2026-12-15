// Owner 2026-12-14 (BRO-9327): the show page used three different score
// layouts by width. Phones had the BRO-9111 design, 640-1023px still had the
// old side-by-side score cards, and 1024px+ had a badge plus an
// "Audience: B+" pill. The phone design now renders at every width. This
// fails if a width-gated score layout comes back.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const hero = readFileSync(new URL('../../src/components/show-page/ShowHeroRedesign.tsx', import.meta.url), 'utf8');

const openTag = (id) => {
  const at = hero.indexOf(`data-testid="${id}"`);
  assert.ok(at > 0, `${id} not found`);
  return hero.slice(hero.lastIndexOf('<a ', at), at);
};

test('critic and audience rows are not hidden at any width', () => {
  for (const id of ['hero-critic-row', 'hero-audience-row']) {
    assert.doesNotMatch(openTag(id), /\b(max-)?(sm|md|lg|xl):(hidden|invisible)\b/, id);
  }
});

test('no second score layout for wider screens', () => {
  assert.doesNotMatch(hero, /hidden sm:grid lg:hidden/, 'old 640-1023px dual score cards are back');
  assert.doesNotMatch(hero, />Audience:</, 'old desktop "Audience:" pill is back');
  assert.equal((hero.match(/<ScoreBadge\b/g) ?? []).length, 1, 'one critic ScoreBadge in the hero');
});

test('audience grade box grows with the critic badge from sm up', () => {
  const at = hero.indexOf('data-testid="hero-audience-row"');
  const row = hero.slice(at, hero.indexOf('</a>', at));
  assert.match(row, /w-16 h-16 rounded-xl[^"]*sm:w-20 sm:h-20/);
});

test('review-age note shows at every width', () => {
  const at = hero.indexOf('data-testid="hero-review-age-note"');
  assert.ok(at > 0, 'review-age note missing');
  assert.doesNotMatch(hero.slice(hero.lastIndexOf('<p ', at), at), /\b(max-)?(sm|md|lg|xl):(hidden|invisible)\b/);
});

// Owner 2026-12-14 (BRO-9327 follow-up): the empty "When are you going?" prompt
// is a quiet line, not a full card, and the list caption no longer repeats the
// To See list (the "On your list" button already says it). Other lists still show.
const plan = readFileSync(new URL('../../src/components/user/WatchlistPlanCard.tsx', import.meta.url), 'utf8');

test('empty plan prompt is a quiet one-line button, set dates keep the card', () => {
  const prompt = plan.slice(plan.indexOf('data-testid="watchlist-plan-prompt"') - 600, plan.indexOf('data-testid="watchlist-plan-prompt"') + 400);
  assert.match(prompt, /h-11/, '44px tap target');
  assert.doesNotMatch(prompt, /card-interactive|<PlanRow/);
  assert.doesNotMatch(plan, /title=\{date \? .*: 'When are you going\?'\}/, 'empty state renders the big card again');
  assert.match(plan, /title=\{`Seeing it \$\{planTitle\(date\)\}`\}/);
});

test('list caption does not repeat the To See list but keeps other lists', () => {
  const at = hero.indexOf('data-testid="hero-list-caption"');
  assert.ok(at > 0, 'caption missing');
  const cap = hero.slice(at, hero.indexOf('</p>', at));
  assert.doesNotMatch(cap, /To See list/);
  assert.match(cap, /firstListContainingShow\.name/);
  assert.match(cap, /of your lists/);
});

// Owner 2026-12-15 (BRO-9401, option A): label, verdict, badge and breakdown bar
// share one shaded panel; the audience row gets the same panel.
test('critic panel holds the critic row and the breakdown bar; audience row is a panel', () => {
  const at = hero.indexOf('data-testid="hero-critic-panel"');
  assert.ok(at > 0, 'critic panel missing');
  const open = hero.slice(hero.lastIndexOf('<div ', at), at);
  assert.match(open, /bg-surface-overlay/);
  const rest = hero.slice(at);
  const row = rest.indexOf('data-testid="hero-critic-row"');
  const bar = rest.indexOf('<ScoreBreakdownBar');
  const take = rest.indexOf('data-testid="hero-critics-take"');
  assert.ok(row > 0 && bar > row && take > bar, `row=${row} bar=${bar} take=${take}`);
  // the panel closes between the bar and Critics' Take
  assert.ok(rest.slice(bar, take).includes('</div>'), 'panel does not close before Critics\' Take');
  const note = rest.indexOf('data-testid="hero-review-age-note"');
  assert.ok(note > row && note < bar, 'review-age note sits inside the panel, before the bar');
  assert.match(openTag('hero-audience-row'), /rounded-lg bg-surface-overlay px-3\.5 py-3/);
});
