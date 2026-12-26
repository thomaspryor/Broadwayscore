// Owner 2026-12-11 (BRO-9111): on phones the critic score box and the
// audience grade box are the same size (64px), matching the app.
// ScoreBadge "lg" is w-16 h-16 on phones, so the grade box must be w-16 h-16 too.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const hero = readFileSync(new URL('../../src/components/show-page/ShowHeroRedesign.tsx', import.meta.url), 'utf8');
const badge = readFileSync(new URL('../../src/components/show-cards/ScoreBadge.tsx', import.meta.url), 'utf8');

const section = (id) => {
  const start = hero.indexOf(`data-testid="${id}"`);
  assert.ok(start > 0, `${id} row not found`);
  return hero.slice(start, hero.indexOf('</a>', start));
};

test('phone critic row uses the lg ScoreBadge (64px on phones)', () => {
  assert.match(section('hero-critic-row'), /<ScoreBadge[^>]*size="lg"/);
  assert.match(badge, /lg: 'w-16 h-16 /);
});

test('phone audience grade box matches the critic box size', () => {
  const row = section('hero-audience-row');
  // className may be a template literal (A+ adds .audience-top-grade, BRO-9401).
  assert.match(row, /className=\{?["`]w-16 h-16 rounded-xl[^"`]*text-3xl/);
  assert.doesNotMatch(row, /w-14 h-14/);
});

// Owner 2026-12-11: audience grade sits under Critics' Take, above the buttons,
// and only the count is underlined ("Based on" stays plain) on both rows.
test('phone audience row sits after Critics\' Take and before the action cluster', () => {
  const take = hero.indexOf('data-testid="hero-critics-take"');
  const aud = hero.indexOf('data-testid="hero-audience-row"');
  const cluster = hero.indexOf('data-testid="hero-action-cluster"');
  assert.ok(take > 0 && aud > take && cluster > aud, `order take=${take} audience=${aud} cluster=${cluster}`);
});

test('phone rows say "Based on" and underline only the count', () => {
  for (const id of ['hero-critic-row', 'hero-audience-row']) {
    const row = section(id);
    assert.match(row, /Based on <span className=\{COUNT_UNDERLINE\}>/, id);
    assert.doesNotMatch(row, /<p className="[^"]*underline[^"]*">/, `${id}: whole line underlined`);
  }
});

test('phone count wording handles a single review or rating', () => {
  assert.match(section('hero-critic-row'), /reviewCount === 1 \? 'review' : 'reviews'/);
  assert.match(section('hero-audience-row'), /audienceCount === 1 \? 'rating' : 'ratings'/);
});
