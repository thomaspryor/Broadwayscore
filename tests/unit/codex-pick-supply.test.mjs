// BRO-8850: the Codex lane's thin supply (2 picks of 465 open cards, 2026-12-06) was measured, not assumed.
// These pin the findings so a later "widen the supply" change has to beat them with a dry-run:
//  - a plain-bounced card a Claude worker has since claimed stays banned (19 of 22 were; handing them back re-runs
//    work Claude already paused),
//  - an untouched one returns after UNCLAIMED_RETRY_MS (that rule already exists),
//  - the card classes Codex was rejected on (corpus-wide edits, private-repo writes) stay skipped,
//  - data-route and alert cards are skipped only for a runner that cannot dispatch, so the cloud/GHA lanes that can are not starved by them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const R = require('../../scripts/lib/codex-runner.js');

const NOW = Date.parse('2026-12-06T21:00:00Z');
const ago = (days) => new Date(NOW - days * 864e5).toISOString();
const bounce = (days, cls = 'genuine-failure') => ({ createdAt: ago(days), body: `${R.BOUNCED_MARKER}\n## Codex runner: not landed, left for the Claude worker\n<!-- codex-bounce-class: ${cls} -->\n\nwhy` });
const claim = (days) => ({ createdAt: ago(days), body: 'Claimed by https://claude.ai/code/session_x' });
const GOOD = { title: 'Fix the small thing', description: '## Acceptance criteria\nVERIFY: node --test tests/unit/x.test.mjs', verify: 'node --test tests/unit/x.test.mjs' };

test('a plain bounce stays banned while the Claude lane has had the card', () => {
  assert.equal(R.codexBouncedRecently([bounce(8), claim(7)], NOW), true);
  assert.equal(R.codexBouncedRecently([bounce(2.4), claim(2)], NOW), true);
});

test('an untouched plain bounce returns to Codex after the unclaimed window, once', () => {
  assert.equal(R.codexBouncedRecently([bounce(1)], NOW), true, 'fresh: the Claude lane gets first go');
  assert.equal(R.codexBouncedRecently([bounce(6)], NOW), false, 'nobody took it in 5+ days');
  assert.equal(R.codexBouncedRecently([bounce(12), bounce(6)], NOW), true, 'a second bounce caps it');
});

test('card classes Codex was rejected on stay skipped', () => {
  const fit = (over) => R.codexCardFit({ ...GOOD, nowMs: NOW, canDispatch: true, comments: [], ...over });
  assert.equal(fit({}).skip, null, 'baseline card is fit');
  assert.equal(fit({ description: `${GOOD.description}\nRescore 1,007 shows` }).skip, 'corpus-wide-data');
  assert.equal(fit({ description: `${GOOD.description}\nEdit broadway-review-texts directly` }).skip, 'private-repo-write');
});

test('route and alert skips depend on the runner capability only', () => {
  const alert = { ...GOOD, title: 'P1: BSC Daily: data check failed', nowMs: NOW, comments: [] };
  assert.equal(R.codexCardFit({ ...alert, canDispatch: false, dataRouteLocked: false }).skip, 'auto-filed-alert');
  assert.equal(R.codexCardFit({ ...alert, canDispatch: true, dataRouteLocked: false }).skip, null);
});
