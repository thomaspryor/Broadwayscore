// BRO-7204 class guard: a fix plan may not put a review back while its link is still another show's page.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
process.on('exit', require('../../scripts/lib/shows-json-fixture.js').useShowsFixture([]));
const { releaseUrlPlanProblems } = require('../../scripts/lib/release-url-plan-checks.js');
const { preflight } = require('../../scripts/lib/preflight-review-fix-plan.js');

const CABARET = 'cabaret-at-the-kit-kat-club-west-end-2021';
const shows = [
  { id: CABARET, title: 'Cabaret at the Kit Kat Club', slug: 'cabaret-at-the-kit-kat-club-west-end', openingDate: '2021-12-12' },
  { id: 'romeo-and-juliet-west-end-2023', title: 'Romeo and Juliet', slug: 'romeo-and-juliet-west-end-2023', openingDate: '2023-06-14' },
];
// The real links from 2027-01-02: bro-10370-g-f released the first, a later plan corrected it to the second.
const WRONG = 'https://www.theguardian.com/stage/2023/jun/18/romeo-and-juliet-almeida-rebecca-frecknall-review-when-winston-went-to-war-with-the-wireless-donmar-warehouse';
const RIGHT = 'https://www.theguardian.com/stage/2021/dec/19/cabaret-playhouse-review-eddie-redmayne-jessie-buckley-best-of-enemies-young-vic';
const file = `${CABARET}/observer--susannah-clapp.json`;
const edit = (field, oldValue, newValue) => ({ type: 'review-field-edit', file, field, oldValue, newValue });
const review = (over = {}) => ({ showId: CABARET, outletId: 'observer', criticName: 'Susannah Clapp', url: WRONG, fullText: 'The Almeida staging races through Verona at speed. '.repeat(20), ...over });
const check = (actions, d) => releaseUrlPlanProblems(actions, { readAfter: () => d, shows, reviewTextsRoot: '/nonexistent' });

test('a release that leaves another show\'s link is refused', () => {
  for (const a of [edit('wrongProduction', true, false), edit('wrongShow', true, false), edit('wrongShow', true, null), edit('wrongShowManualClear', null, true)]) {
    const p = check([a], review());
    assert.equal(p.length, 1, a.field);
    assert.match(p[0], /its link names "Romeo and Juliet"/);
  }
});

test('correcting the link, staying hidden, or not being a release are all fine', () => {
  const release = edit('wrongProduction', true, false);
  assert.deepEqual(check([release], review({ url: RIGHT })), []);
  assert.deepEqual(check([release], review({ wrongShow: true })), []);
  assert.deepEqual(check([edit('wrongProduction', null, true)], review()), []);
  assert.deepEqual(check([edit('criticName', 'A', 'B')], review()), []);
  assert.deepEqual(check([release], null), []);
  assert.deepEqual(check([release], review({ url: 'https://example.com/2023/a-night-to-remember' })), []);
});

test('the plan replay refuses it, and passes the same plan once the link is right', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'release-url-'));
  try {
    const rt = path.join(root, 'rt');
    fs.mkdirSync(path.join(rt, CABARET), { recursive: true });
    fs.writeFileSync(path.join(rt, file), JSON.stringify(review({ wrongProduction: true })));
    const core = path.join(root, 'core');
    fs.mkdirSync(core);
    fs.writeFileSync(path.join(core, 'shows.json'), JSON.stringify({ shows }));
    const run = (actions) => {
      const plan = path.join(root, 'plan.json');
      fs.writeFileSync(plan, JSON.stringify({ issueNumber: 'bro-test', status: 'pending', plan: { actions } }));
      const logs = [];
      const { failed } = preflight([plan], { reviewTextsDir: rt, coreDataDir: core, log: (m) => logs.push(m) });
      return { failed, logs: logs.join('\n') };
    };
    const release = [edit('wrongProduction', true, false), edit('wrongProductionManualClear', null, true)];
    const bad = run(release);
    assert.equal(bad.failed, 1, bad.logs);
    assert.match(bad.logs, /FAIL .*its link names "Romeo and Juliet"/);
    // A joint article whose own text is about this show is fine whatever its link says.
    fs.writeFileSync(path.join(rt, file), JSON.stringify(review({ wrongProduction: true, fullText: `Cabaret at the Kit Kat Club is a triumph. ${'The Playhouse is a smoky den. '.repeat(20)}` })));
    assert.equal(run(release).failed, 0);
    fs.writeFileSync(path.join(rt, file), JSON.stringify(review({ wrongProduction: true, url: RIGHT })));
    assert.equal(run(release).failed, 0);
  } finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }); }
});
