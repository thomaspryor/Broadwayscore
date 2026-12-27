// BRO-9345: gather-reviews.js acted on the router's reject and reroute but dropped its accept-with-flag, so a SERP
// stub for another production's house was stored as an ordinary review of this one (Arturo Ui at the Swan, Stratford,
// filed under the Donmar run on 2026-12-27). This runs the real createReviewFile against a temp corpus.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DONMAR = 'the-resistible-rise-of-arturo-ui-off-west-end-2017';
const shows = [
  { id: DONMAR, title: 'The Resistible Rise of Arturo Ui', slug: DONMAR, category: 'off-west-end', status: 'closed', venue: 'Donmar Warehouse', openingDate: '2017-05-02', closingDate: '2017-06-17' },
  { id: 'the-resistible-rise-of-arturo-ui-royal-shakespeare-regional-2026', title: 'The Resistible Rise of Arturo Ui', slug: 'arturo-rsc', category: 'regional', status: 'closed', venue: 'Royal Shakespeare Theatre, Stratford-upon-Avon', openingDate: '2026-04-22' },
];

function write(review) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gather-ambiguous-'));
  try {
    const texts = path.join(tmp, 'review-texts');
    fs.mkdirSync(path.join(texts, DONMAR), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'shows.json'), JSON.stringify({ shows }));
    const code = `const g=require(${JSON.stringify(path.join(ROOT, 'scripts/gather-reviews.js'))});
      Promise.resolve(g.createReviewFile(${JSON.stringify(DONMAR)}, ${JSON.stringify(review)}, {})).then((r)=>{console.log('RESULT '+JSON.stringify(r));process.exit(0)});`;
    const r = spawnSync(process.execPath, ['-e', code], {
      cwd: ROOT, encoding: 'utf8', timeout: 60000,
      env: { ...process.env, SHOWS_JSON_PATH: path.join(tmp, 'shows.json'), REVIEW_TEXTS_DIR: texts },
    });
    const dir = path.join(texts, DONMAR);
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
    assert.equal(files.length, 1, `expected one stored review\n${r.stdout}\n${r.stderr}`);
    return JSON.parse(fs.readFileSync(path.join(dir, files[0]), 'utf8'));
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

const base = { outletId: 'thereviewshub', outlet: 'The Reviews Hub', criticName: 'Unknown', source: 'serp-discovery', publishDate: null };

test('an undated stub naming the other production\'s house is stored flagged', () => {
  const d = write({ ...base, url: 'https://www.thereviewshub.com/the-resistible-rise-of-arturo-ui-swan-theatre-stratford-upon-avon/' });
  assert.equal(d.wrongProduction, true);
  assert.equal(d.wrongProductionReason, 'ambiguous-production');
});

test('a stub naming no other house is stored unflagged', () => {
  const d = write({ ...base, url: 'https://www.thereviewshub.com/the-resistible-rise-of-arturo-ui-donmar-warehouse-london/' });
  assert.ok(!d.wrongProduction);
});
