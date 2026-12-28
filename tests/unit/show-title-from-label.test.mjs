// BRO-9872: welcome-setup.spec.ts took the text before the first comma as the title, so "Oh, Mary!" read as
// "Oh" and the signed-in save tests went red the day it reached the first two cards (Dec 27 2026).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { titleFromLabel } from '../e2e/helpers/show-title-from-label.ts';

const TITLES = ['Oh', 'Hamilton', 'Oh, Mary!', 'Good Night, and Good Luck', 'Good Night'];

test('a title with a comma is read whole, with or without words after it', () => {
  assert.equal(titleFromLabel('Oh, Mary!, critic score 88, tap to save to To See', TITLES), 'Oh, Mary!');
  assert.equal(titleFromLabel('Oh, Mary!', TITLES), 'Oh, Mary!');
  assert.equal(titleFromLabel('Good Night, and Good Luck, seen, tap to rate', TITLES), 'Good Night, and Good Luck');
  assert.equal(titleFromLabel('Hamilton, already in My Shows', TITLES), 'Hamilton');
});

test('an unknown label throws instead of returning a half title', () => {
  assert.throws(() => titleFromLabel('Hamiltonian, critic score 80', TITLES), /no known show title/);
  assert.throws(() => titleFromLabel('', TITLES), /no known show title/);
});

test('no e2e spec cuts an aria-label at its first comma', () => {
  const dir = new URL('../e2e/', import.meta.url);
  const bad = fs.readdirSync(dir).filter((f) => f.endsWith('.ts'))
    .filter((f) => /aria-label[^\n]*\.split\(','\)|label\.split\(','\)/.test(fs.readFileSync(new URL(f, dir), 'utf8')));
  assert.deepEqual(bad, [], 'use titleFromLabel (tests/e2e/helpers/show-title-from-label.ts)');
});
