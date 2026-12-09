import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const { snippets } = createRequire(import.meta.url)('../../scripts/lib/cv-wrongproduction-excerpts.js');

test('BRO-9038: snippets return windows around venue wording, spaced apart', () => {
  const t = 'x'.repeat(50) + ' at the Off-Broadway venue ' + 'y'.repeat(600) + ' the West End transfer ' + 'z'.repeat(50);
  const s = snippets(t);
  assert.equal(s.length, 2);
  assert.match(s[0], /Off-Broadway/i);
  assert.match(s[1], /West End/i);
  assert.deepEqual(snippets('nothing relevant here'), []);
});

test('BRO-9038: the CLI prints lede, reasoning and snippets, and fails loudly on missing input', (t) => {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'cvx-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  const audit = path.join(d, 'audit.json');
  fs.writeFileSync(audit, JSON.stringify({ hits: [{ showId: 'demo-1', openingDate: '2026-01-01', violations: [{ filename: 'a.json', cvReasoning: 'x' }, { filename: 'gone.json' }] }] }));
  fs.mkdirSync(path.join(d, 'demo-1'));
  const body = 'A fine review of the show. '.repeat(20) + 'It first ran in the West End before this run. ' + 'pad '.repeat(50);
  fs.writeFileSync(path.join(d, 'demo-1', 'a.json'), JSON.stringify({ fullText: body, publishDate: '2026-01-02', contentVerification: { wrongProduction: true, confidence: 'high', reasoning: 'marker-reason' } }));
  const run = (args, env = {}) => spawnSync('node', ['scripts/lib/cv-wrongproduction-excerpts.js', ...args], { cwd: root, encoding: 'utf8', env: { ...process.env, AUDIT_PATH: audit, REVIEW_TEXTS_DIR: d, ...env } });
  const r = run(['demo-1']);
  assert.equal(r.status, 1, 'one file is missing so the run must not exit 0');
  assert.match(r.stdout, /marker-reason/);
  assert.match(r.stdout, /lede: A fine review/);
  assert.match(r.stdout, /snip: .*West End/);
  assert.match(r.stdout, /gone\.json \| FILE MISSING/);
  const u = run(['nope-1']);
  assert.equal(u.status, 1);
  assert.match(u.stderr, /not in audit hits: nope-1/);
  assert.equal(run(['demo-1'], { REVIEW_TEXTS_DIR: path.join(d, 'absent') }).status, 1);
  assert.equal(run([]).status, 2);
});
