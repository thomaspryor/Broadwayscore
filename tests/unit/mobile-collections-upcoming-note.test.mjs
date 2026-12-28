/**
 * BRO-9932: a list row for a show that has not opened says when it starts, as
 * the website card does. Calls the real note builder (CLAUDE.md §15).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
require('tsx/cjs');
const { rowNote } = require('../../src/lib/mobile-collection-notes.ts');

const note = (show, own = null) => rowNote(show, own);

test('a show not yet open gets the website date wording', () => {
  assert.equal(note({ status: 'upcoming', openingDate: '2027-03-04' }), 'Opens Mar 4, 2027');
  assert.equal(note({ status: 'previews', previewsStartDate: '2027-02-01', openingDate: '2027-03-04' }), 'Opens Mar 4, 2027');
  assert.equal(note({ status: 'upcoming', previewsStartDate: '2027-02-01' }), 'Previews Feb 1, 2027');
  assert.equal(note({ status: 'announced' }), 'Announced, dates TBA');
});

test('an open or closed show gets no date note', () => {
  assert.equal(note({ status: 'open', openingDate: '2020-01-01' }), null);
  assert.equal(note({ status: 'closed', openingDate: '2020-01-01' }), null);
});

test('a row that already has a note keeps it', () => {
  assert.equal(note({ status: 'upcoming', openingDate: '2027-03-04' }, 'From £25'), 'From £25');
});

test('every app list row goes through it', () => {
  const src = fs.readFileSync(new URL('../../src/lib/mobile-collections.ts', import.meta.url), 'utf8');
  assert.match(src, /collectionRowScore\(show\), rowNote\(show, note\)\]/);
});
