// BRO-10436: the ingest path must refuse a round-up page (theatreinla rows on two tours).
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

test('ingest-review-from-url.js refuses a round-up page before writing anything', () => {
  let out = '';
  try {
    execFileSync(process.execPath, ['scripts/ingest-review-from-url.js', '--show=stereophonic-tour-2025', '--url=https://www.theatreinla.com/stereophonic/10926/', '--dry-run'], { encoding: 'utf8', stdio: 'pipe', timeout: 120000 });
  } catch (e) { out = `${e.stdout}${e.stderr}`; }
  assert.match(out, /roundup-page page, not a review/);
});
