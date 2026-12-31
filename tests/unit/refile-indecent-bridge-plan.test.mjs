// LIVE-DATA-LANE: reads the landed pending-fix plan under data/, which the apply run rewrites.
// BRO-10139: the landed plan files Michael Giltz's HuffPost review under the
// 2015 View From the Bridge and leaves both old copies alone. (Indecent's AP
// review already sits under indecent-off-broadway-2016, filed by discovery on
// 2026-12-28, so the plan carries no Indecent action.)
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const plan = JSON.parse(readFileSync(new URL('../../data/pending-fixes/bro-10139-2.json', import.meta.url), 'utf8')).plan;
const OLD = ['indecent-2017/ap--jennifer-farrar.json', 'a-view-from-the-bridge-2010/huffpost--michael-glitz.json'];

test('files the HuffPost review under the 2015 revival', () => {
  const ingest = plan.actions.find((a) => a.script === 'ingest-manual-review.js');
  assert.match(ingest.args, /--show=a-view-from-the-bridge-2015 /);
  assert.match(ingest.args, /theater-strong-but-cracke_b_8569994 /);
  assert.match(ingest.args, /--stars=3\/4 /);
});

test('neither old copy is touched, so neither is un-hidden', () => {
  const text = JSON.stringify(plan.actions);
  for (const old of OLD) assert.ok(!text.includes(old), old);
});
