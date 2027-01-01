// LIVE-DATA-LANE: checks the real ceremony list the show Timeline reads its Tony days from.
/**
 * Every Tony ceremony since 1998 carries the day its nominations were announced (BRO-10430).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const { ceremonies } = JSON.parse(readFileSync(new URL('../../data/tony-ceremony-dates.json', import.meta.url), 'utf8'));

test('every ceremony since 1998 has a nomination day before its ceremony', () => {
  for (const c of ceremonies.filter((x) => x.ceremony >= 52)) {
    assert.ok(c.nominations && c.nominations < c.date, `ceremony ${c.ceremony}`);
  }
});
