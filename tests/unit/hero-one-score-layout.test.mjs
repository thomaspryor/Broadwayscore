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
