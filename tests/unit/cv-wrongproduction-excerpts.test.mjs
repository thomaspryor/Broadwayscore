import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
const { snippets } = createRequire(import.meta.url)('../../scripts/cv-wrongproduction-excerpts.js');

test('BRO-9038: snippets return windows around venue wording, spaced apart', () => {
  const t = 'x'.repeat(50) + ' at the Off-Broadway venue ' + 'y'.repeat(600) + ' the West End transfer ' + 'z'.repeat(50);
  const s = snippets(t);
  assert.equal(s.length, 2);
  assert.match(s[0], /Off-Broadway/i);
  assert.match(s[1], /West End/i);
  assert.deepEqual(snippets('nothing relevant here'), []);
});

test('BRO-9038: the CLI prints lede and reasoning for a hit file, and needs a show id', () => {
  const root = new URL('../../', import.meta.url).pathname;
  const audit = JSON.parse(fs.readFileSync(path.join(root, 'data/audit/cv-wrongproduction-lifetime.json'), 'utf8'));
  const h = audit.hits[0];
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'cvx-'));
  fs.mkdirSync(path.join(d, h.showId));
  fs.writeFileSync(path.join(d, h.showId, h.violations[0].filename), JSON.stringify({ fullText: 'A fine review of the show at the Broadway house. '.repeat(20), publishDate: '2026-01-02', contentVerification: { wrongProduction: true, confidence: 'high', reasoning: 'marker-reason' } }));
  const r = spawnSync('node', ['scripts/cv-wrongproduction-excerpts.js', h.showId], { cwd: root, encoding: 'utf8', env: { ...process.env, REVIEW_TEXTS_DIR: d } });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /marker-reason/);
  assert.match(r.stdout, /lede: A fine review/);
  assert.equal(spawnSync('node', ['scripts/cv-wrongproduction-excerpts.js'], { cwd: root, encoding: 'utf8' }).status, 2);
});
