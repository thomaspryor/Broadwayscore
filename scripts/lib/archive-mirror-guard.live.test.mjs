// LIVE-DATA-LANE: reads data/outlet-registry.json (untracked core data) through createOrMergeReviewFile's mirror guard and through the real registry entry for jasonraize. Runs in check-corpus-drift.yml, not test.yml's blocking batch (BRO-8107).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { archiveMirrorForeignCritic } = require('./archive-mirror-guard.js');
const { makeTmpDir } = require('./tmpdir-for-tests.js');
const URL_ = 'http://www.jasonraize.net/pr_tlk_spt112197.html';

test('real registry: jasonraize is the mirror outlet', () => {
  const p = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'data', 'outlet-registry.json');
  const reg = JSON.parse(fs.readFileSync(p, 'utf8')).outlets;
  assert.equal(archiveMirrorForeignCritic({ outletId: 'jasonraize', criticName: 'Michael Sommers', url: URL_ }, reg).refuse, true);
});

test('createOrMergeReviewFile refuses a mirror reprint and writes nothing', (t) => {
  const { createOrMergeReviewFile } = require('./review-file-writer.js');
  const dir = makeTmpDir(t, 'mirror-guard-');
  const r = createOrMergeReviewFile('the-lion-king-1997', {
    outletId: 'jasonraize', outlet: 'jasonraize', criticName: 'Frank Scheck', url: URL_,
    fields: { source: 'show-score-playwright' },
  }, { reviewTextsDir: dir, dryRun: false });
  assert.equal(r.action, 'skipped');
  assert.equal(r.reason, 'archive-mirror-reprint');
  assert.equal(r.durable, true);
  assert.deepEqual(fs.readdirSync(dir), []);
});

// BRO-10405: the real Show Score rows name the paper (or nobody), not the mirror. The writer's URL
// refinement turned each into the mirror's outlet AFTER the guard had already passed it.
for (const [outlet, criticName, url] of [
  ['NJ.com', 'Michael Sommers', 'http://www.jasonraize.net/pr_tlk_njsl111497.html'],
  ['The Associated Press', 'Michael Kuchwara', 'http://www.jasonraize.net/pr_tlk_ftu112397.html'],
  ['New York Stage Review', 'Frank Scheck', URL_],
  ['Reuters', 'Frank Scheck', URL_],
]) {
  test(`a mirror reprint labelled "${outlet}" is refused after the URL refinement too`, (t) => {
    const { createOrMergeReviewFile } = require('./review-file-writer.js');
    const dir = makeTmpDir(t, 'mirror-guard-');
    const r = createOrMergeReviewFile('the-lion-king-1997', {
      outlet, criticName, url, source: 'show-score', fields: { showScoreExcerpt: 'A stunning stage event.' },
    }, { reviewTextsDir: dir, dryRun: false });
    assert.equal(r.reason, 'archive-mirror-reprint');
    assert.deepEqual(fs.readdirSync(dir), []);
  });
}
