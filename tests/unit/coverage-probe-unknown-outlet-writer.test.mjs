// LIVE-DATA-LANE: the real review writer loads data/shows.json and data/critic-registry.json (BRO-9850)
// Second half of coverage-probe-unknown-outlet-autoingest.test.mjs: the provisional outlet reaches a file.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { ingestOutletForUrl, PROVISIONAL_CALLER } = require('../../scripts/lib/ingest-url-outlet.js');
const { createOrMergeReviewFile } = require('../../scripts/lib/review-file-writer.js');

const NEW_SITE = 'https://www.zzqstagepost.com.au/reviews/the-show';

test('the review writer files the review under the provisional outlet, and once', () => {
  const showId = 'zzq-example-show-2026';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro9850-w-'));
  try {
    const { outletId, displayName } = ingestOutletForUrl(NEW_SITE, { caller: PROVISIONAL_CALLER, stagedHosts: new Map(), reviewTextsDir: dir });
    const write = () => createOrMergeReviewFile(showId, {
      outletId, outlet: displayName, criticName: 'Pat Example', url: NEW_SITE, source: 'ingest-urls',
      fields: { ingestSource: PROVISIONAL_CALLER, fullText: 'The cast gives this production real warmth and the staging is inventive throughout. '.repeat(20) },
    }, { reviewTextsDir: dir, knownShowIds: [showId] });
    assert.equal(write().action, 'new');
    write();
    const files = fs.readdirSync(path.join(dir, showId)).filter((f) => f.endsWith('.json'));
    assert.deepEqual(files, ['zzqstagepost--pat-example.json']);
    const saved = JSON.parse(fs.readFileSync(path.join(dir, showId, files[0]), 'utf8'));
    assert.equal(saved.outletId, 'zzqstagepost');
    assert.equal(saved.url, NEW_SITE);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
