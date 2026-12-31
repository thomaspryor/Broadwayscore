import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { sameReviewText } = require('../../scripts/lib/cross-outlet-same-text.js');

const text = Array.from({ length: 250 }, (_, i) => `word${String.fromCharCode(97 + Math.floor(i / 26))}${String.fromCharCode(97 + i % 26)} extraordinary`).join(' ');
test('long shared text survives different URLs and critic names', () => {
  assert.equal(sameReviewText({ fullText: text }, { fullText: text + ' extra words' }), true);
});
test('short or unrelated text is not evidence of a renamed primary', () => {
  assert.equal(sameReviewText({ fullText: 'short' }, { fullText: 'short' }), false);
  assert.equal(sameReviewText({ fullText: text }, { fullText: 'unrelated performance '.repeat(300) }), false);
  assert.equal(sameReviewText({}, { fullText: text }), false);
});

test('deletion cascade preserves exclusion when another copy survives', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { cascadeClearDuplicateRefs } = require('../../scripts/lib/cascade-clear-duplicate-refs.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'same-text-'));
  try {
    const copy = { fullText: text, crossOutletDuplicate: true, crossOutletPrimaryFile: 'show/old.json' };
    fs.writeFileSync(path.join(dir, 'copy.json'), JSON.stringify(copy));
    fs.writeFileSync(path.join(dir, 'surviving.json'), JSON.stringify({ fullText: text, assignedScore: 70, criticName: 'Other Critic', url: 'https://other.example/review' }));
    cascadeClearDuplicateRefs(dir, 'old.json');
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'copy.json'))).crossOutletDuplicate, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});


test('deletion releases a canonical review when its only twin is excluded', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { cascadeClearDuplicateRefs } = require('../../scripts/lib/cascade-clear-duplicate-refs.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'same-text-cascade-'));
  try {
    const review = { fullText: text, assignedScore: 70, criticName: 'A Critic', url: 'https://example.test/review', crossOutletDuplicate: true, crossOutletPrimaryFile: 'show/old.json' };
    fs.writeFileSync(path.join(dir, 'named.json'), JSON.stringify(review));
    fs.writeFileSync(path.join(dir, 'unknown.json'), JSON.stringify({ ...review, duplicateOf: 'named.json' }));
    cascadeClearDuplicateRefs(dir, 'old.json');
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'named.json'))).crossOutletDuplicate, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('audit repoints a missing primary to a live same-text review', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'same-text-audit-'));
  const previous = process.env.REVIEW_TEXTS_DIR;
  try {
    const show = path.join(dir, 'fixture-show');
    fs.mkdirSync(show);
    fs.writeFileSync(path.join(show, 'copy--first.json'), JSON.stringify({ fullText: text, url: 'https://copy.example/a', criticName: 'First Critic', assignedScore: 70, crossOutletDuplicate: true, crossOutletPrimaryFile: 'fixture-show/gone.json' }));
    fs.writeFileSync(path.join(show, 'original--second.json'), JSON.stringify({ fullText: text, url: 'https://original.example/b', criticName: 'Second Critic', assignedScore: 70 }));
    process.env.REVIEW_TEXTS_DIR = dir;
    const script = require.resolve('../../scripts/audit-duplicate-of-url-mismatch.js');
    delete require.cache[script];
    const result = require(script).audit({ lookupShow: () => undefined }).mismatches.find(m => m.file === 'copy--first.json');
    assert.equal(result.reason, 'primary-renamed');
    assert.equal(result.action, 'repoint');
    assert.equal(result.siblingUrl, 'fixture-show/original--second.json');
    assert.equal(JSON.parse(fs.readFileSync(path.join(show, 'copy--first.json'))).crossOutletDuplicate, true);
  } finally {
    if (previous === undefined) delete process.env.REVIEW_TEXTS_DIR; else process.env.REVIEW_TEXTS_DIR = previous;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
