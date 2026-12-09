// BRO-9062: add-requested-show.js exit 3 (ready add-show plan) must reach a Linear card and a green run;
// exit 1 (refusal) must stay red. Card building is tested through the real functions.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { buildCard, fileCard } = require('../../scripts/file-add-show-plan-card.js');
const { isSafeCheckCommand } = require('../../scripts/lib/check-paths.js');

const yml = fs.readFileSync(new URL('../../.github/workflows/add-requested-show.yml', import.meta.url), 'utf8');
const action = { show: { id: 'two-strangers-off-broadway-2026', title: 'Two Strangers', category: 'off-broadway', openingDate: '2026-12-01' }, description: 'Add Two Strangers' };

test('workflow captures rc, files a card on 3 and stays red on other failures', () => {
  assert.match(yml, /set \+e[\s\S]*?rc=\$\?[\s\S]*?set -e/);
  assert.match(yml, /\[ "\$rc" -eq 3 \][\s\S]*file-add-show-plan-card\.js[\s\S]*&& rc=0 \|\| rc=3/);
  assert.match(yml, /exit "\$rc"/);
  assert.match(yml, /LINEAR_API_KEY: \$\{\{ secrets\.LINEAR_API_KEY \}\}/);
});

test('the request title is never interpolated into a run script', () => {
  const runs = yml.split(/\n\s+run: \|\n/).slice(1).map((b) => b.split(/\n\s{6}- name:/)[0]);
  for (const r of runs) assert.doesNotMatch(r, /\$\{\{\s*inputs\.(title|venue_hint)/);
});

test('card holds the show id, the plan JSON and a safe VERIFY line', () => {
  const c = buildCard({ action, requestTitle: 'two strangers', runUrl: 'https://x/run/1' });
  assert.match(c.title, /two-strangers-off-broadway-2026/);
  assert.ok(c.notes.includes('"id": "two-strangers-off-broadway-2026"'));
  const v = c.notes.match(/^VERIFY: (.+)$/m)[1];
  assert.ok(isSafeCheckCommand(v), v);
});

test('fileCard: filed and already-open (8) are success, other failures are not', () => {
  const card = buildCard({ action, requestTitle: 't' });
  const mk = (status) => () => ({ status, stdout: '', stderr: '' });
  assert.equal(fileCard(card, { run: mk(0), log() {} }), 0);
  assert.equal(fileCard(card, { run: mk(8), log() {} }), 0);
  assert.equal(fileCard(card, { run: mk(2), log() {} }), 1);
});
