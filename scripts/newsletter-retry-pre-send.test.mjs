// LIVE-DATA-LANE: spawns scripts/newsletter/pre-send-check.mjs, which reads bot-ledger audit files (gap-audit-checkpoint, t1-coverage-ack, show-review-gap). Runs in check-corpus-drift.yml, not test.yml's blocking batch (BRO-9686).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const root = path.resolve(import.meta.dirname, '..');

const meta = { weekStart: '2026-12-14', edition: 'west-end', openingShows: [{ id: 'cirque-alice-west-end-2026', title: 'Cirque Alice', image: null }], sections: [] };
const opening = meta.openingShows[0];

test('real pre-send producer writes structured failures, retains the hard stop, and clears stale requests', (t) => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'newsletter-image-retry-'));
  t.after(() => fs.rmSync(outDir, { recursive: true, force: true }));
  const html = '<html><body>{{{RESEND_UNSUBSCRIBE_URL}}}<!-- BODY_SECTIONS_START -->Cirque Alice</body></html>';
  const htmlPath = path.join(outDir, `A-${meta.weekStart}.html`);
  const metaPath = path.join(outDir, `A-${meta.weekStart}.meta.json`);
  const reportPath = path.join(outDir, `A-${meta.weekStart}.pre-send.json`);
  fs.writeFileSync(htmlPath, html);
  fs.writeFileSync(metaPath, JSON.stringify({ ...meta, subject: 'Weekly roundup' }));
  const run = () => spawnSync(process.execPath, ['scripts/newsletter/pre-send-check.mjs', meta.weekStart], {
    cwd: root, encoding: 'utf8', timeout: 30000,
    env: { ...process.env, NEWSLETTER_OUT_DIR: outDir, NEWSLETTER_EDITION: 'west-end', NEWSLETTER_SKIP_IMAGE_FETCH: '1', NEWSLETTER_PRE_SEND_NOW: '2026-12-20T17:10:00Z' },
  });
  const failed = run();
  assert.equal(failed.status, 1, failed.stderr);
  assert.match(failed.stderr, /NO show image/);
  assert.equal(fs.readFileSync(htmlPath, 'utf8'), html);
  assert.deepEqual(JSON.parse(fs.readFileSync(reportPath)).missingImageShowIds, [opening.id]);
  // The producer-to-planner handoff: the real gate must emit a retry request.
  const written = JSON.parse(fs.readFileSync(reportPath));
  assert.equal(written.imageRetry.refresh.inputs.edition, 'west-end');
  assert.equal(written.imageRetry.imageFetch.inputs.show_id, opening.id);
  // Successful and unrelated-failure reruns must overwrite any previous request.
  fs.writeFileSync(metaPath, JSON.stringify({ ...meta, openingShows: [], subject: 'Weekly roundup' }));
  fs.writeFileSync(reportPath, JSON.stringify({ imageRetry: { stale: true } }));
  const passed = run();
  assert.equal(passed.status, 0, passed.stderr);
  const cleared = JSON.parse(fs.readFileSync(reportPath));
  assert.equal(cleared.hardFailureCount, 0);
  assert.deepEqual(cleared.missingImageShowIds, []);
  assert.equal(cleared.imageRetry, null);
  fs.writeFileSync(htmlPath, '<html><body><!-- BODY_SECTIONS_START -->Hello</body></html>');
  assert.equal(run().status, 1);
  assert.equal(JSON.parse(fs.readFileSync(reportPath)).imageRetry, null);
  fs.writeFileSync(reportPath, JSON.stringify({ imageRetry: { stale: true } }));
  fs.rmSync(metaPath);
  assert.equal(run().status, 1);
  assert.equal(fs.existsSync(reportPath), false, 'an early failure must clear the old request too');
});
