import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { knownDesignNotes } = require('../lib/friction-known-design');

test('live config: says TodayTix concentration is intended and names hidden sellers', () => {
  const notes = knownDesignNotes();
  assert.match(notes, /ONE ticket button, and TodayTix comes first/);
  assert.match(notes, /Hidden on purpose.*Telecharge.*StubHub/);
  assert.match(notes, /no TodayTix link: Ticketmaster/);
  assert.match(notes, /On shows that have a TodayTix link/);
  assert.match(notes, /broken, dead or missing is still worth reporting/);
});

test('follows the config when a platform is un-hidden', () => {
  const notes = knownDesignNotes({ rendering: { TodayTix: { priority: 1 }, Telecharge: { priority: 2 } } });
  assert.doesNotMatch(notes, /Hidden on purpose|no TodayTix link/);
});

test('the analyzer prompt includes the notes', () => {
  const src = fs.readFileSync(new URL('../posthog-friction-analyzer.js', import.meta.url), 'utf8');
  assert.match(src, /const prompt = `[\s\S]*?\$\{knownDesignNotes\(\)\}[\s\S]*?ANALYTICS DATA:/);
});

test('BRO-10156: app promo clicks are not judged against all visitors', () => {
  assert.match(knownDesignNotes(), /phone_strip promo shows only to iPhone visitors outside Safari.*never report a low click rate/);
});
