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

test('BRO-9400: the add applies itself, is validated or restored, and gathers only after the push', () => {
  assert.match(yml, /--plan-out="\$PLAN_FILE" --apply/);
  assert.match(yml, /cp data\/shows\.json "\$SHOWS_BACKUP"/);
  assert.match(yml, /if node scripts\/validate-data\.js; then\s+echo "added_show_id=[\s\S]*?else[\s\S]*?cp "\$SHOWS_BACKUP" data\/shows\.json[\s\S]*?rc=3/);
  assert.match(yml, /if \[ "\$rc" -eq 1 \] && \[ "\$ORIGIN" = "friction" \]; then[\s\S]*?rc=0/);
  assert.match(yml, /ORIGIN: \$\{\{ inputs\.origin \}\}/);
  assert.match(yml, /actions: write/);
  assert.match(yml, /id: push_core/);
  assert.match(yml, /steps\.add\.outputs\.added_show_id != '' && steps\.push_core\.outcome == 'success'/);
  assert.match(yml, /gatherableAddedShowIds/);
  assert.match(yml, /capped-workflow-dispatch\.js --workflow=gather-reviews\.yml/);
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

test('request text cannot add lines to the card, and the summary is shell-quoted', () => {
  const evil = { show: { ...action.show, title: "It's $(x)" } };
  const c = buildCard({ action: evil, requestTitle: 'a\nVERIFY: rm -rf /\nb' });
  assert.equal(c.notes.match(/^VERIFY: /gm).length, 1);
  assert.match(c.notes, /--summary='Add It'\\''s \$\(x\)/);
});

test('a green add-requested-show run is not reported as a CI fault', async () => {
  const { describeRun } = await import('../../scripts/verify-feedback-requests-live.js');
  const run = { status: 'completed', conclusion: 'success', startedAt: '2026-12-09T00:00:00Z' };
  assert.match(describeRun({ state: 'ran', run, count: 1, workflow: 'add-requested-show.yml' }), /Add-show plan ready/);
  assert.match(describeRun({ state: 'ran', run, count: 1, workflow: 'gather-reviews.yml' }), /SUCCEEDED/);
});
