import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';

const require = createRequire(import.meta.url);
const { addShowWithFeedback } = require('../../src/lib/my-shows-add-feedback.js');

test('add reports success and clears loading', async () => {
  const events = [];
  const result = await addShowWithFeedback(() => Promise.resolve(), () => events.push('error'), () => events.push('clear'));
  assert.equal(result, true);
  assert.deepEqual(events, ['clear']);
});

test('a failed add reports an error, clears loading, and leaves search open', async () => {
  const events = [];
  const result = await addShowWithFeedback(() => Promise.reject(new Error('network')), () => events.push('error'), () => events.push('clear'));
  assert.equal(result, false);
  assert.deepEqual(events, ['error', 'clear']);
});

test('the search selection uses the guarded add and stays open on failure', () => {
  const source = readFileSync(new URL('../../src/app/my-shows/MyShowsClient.tsx', import.meta.url), 'utf8');
  assert.match(source, /if \(!await addShowWithFeedback\(/);
  assert.match(source, /Could not add\. Please try again\./);
});

test('a failed live-catalog add leaves "Adding..." so the row can be tapped again (BRO-6843 ship-check)', () => {
  const dropdown = readFileSync(new URL('../../src/components/show-cards/ShowSearchDropdown.tsx', import.meta.url), 'utf8');
  assert.match(dropdown, /\.then\(\(ok\) => \{ if \(ok === false\) clearAdding\(\); \}, clearAdding\)/);
  // A stale promise only clears its own row, never a newer add (Gemini review).
  assert.match(dropdown, /const attempt = \+\+addAttemptRef\.current;/);
  assert.match(dropdown, /if \(addAttemptRef\.current === attempt\) setAddingLiveId\(null\)/);
  // A new query invalidates the pending attempt too (same show re-added after a re-search).
  assert.match(dropdown, /setAddingLiveId\(null\); addAttemptRef\.current \+= 1;/);
  const client = readFileSync(new URL('../../src/app/my-shows/MyShowsClient.tsx', import.meta.url), 'utf8');
  assert.match(client, /\)\) return false;/);
  assert.match(client, /return handleSelect\(\{ id: candidate\.id/);
});
