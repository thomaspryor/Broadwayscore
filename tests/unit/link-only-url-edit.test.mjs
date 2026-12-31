// RULE21 BRO-10274: a link correction must preserve the separately verified review.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { applyReviewFieldEdit, executeReviewFieldEditIn } = require('../../scripts/lib/review-field-edit');
const stamp = { fixId: 'bro-10274-fixture', at: '2026-12-30T00:00:00Z' };
const body = 'A synthetic review of the original production. '.repeat(30);
const record = { showId: 'fixture-2012', outletId: 'fixture-paper', url: 'https://paper.example/review/new-run',
  fullText: body, assignedScore: 82, originalScore: '4/5', wrongProduction: false,
  contentTier: 'complete', contentVerification: { isValid: true }, firstSeenAt: '2020-01-01',
  llmScore: { score: 82 }, approvedFixes: [{ fixId: 'prior' }], needsRefetch: false };
const sibling = { showId: 'fixture-2025', outletId: record.outletId, url: record.url };
const action = { type: 'review-field-edit', file: 'fixture-2012/paper--critic.json', field: 'url',
  oldValue: record.url, newValue: 'https://paper.example/review/original-run', linkOnly: true,
  fullTextHash: createHash('sha256').update(body).digest('hex'),
  siblingFile: 'fixture-2025/paper--critic.json', siblingUrl: sibling.url,
  description: 'The stored text and original production were checked against the replacement article.' };
const context = { folder: 'fixture-2012', file: 'paper--critic.json', linkOnlySibling: sibling };

function preserving(before, after, url) {
  assert.equal(after.url, url);
  assert.deepEqual(Object.fromEntries(Object.entries(after).filter(([k]) => !['url', 'approvedFixes'].includes(k))),
    Object.fromEntries(Object.entries(before).filter(([k]) => !['url', 'approvedFixes'].includes(k))));
  assert.deepEqual(after.approvedFixes.slice(0, -1), before.approvedFixes);
  assert.equal(after.approvedFixes.at(-1).linkOnly, true);
}

test('link-only edit preserves all text, scores, flags and metadata', () => {
  const res = applyReviewFieldEdit(record, action, stamp, context);
  assert.equal(res.ok, true, res.reason);
  preserving(record, res.record, action.newValue);
});

test('a timestamped archive copy is allowed, including the reused original page', () => {
  const newValue = `https://web.archive.org/web/20130602120000/${record.url}`;
  const res = applyReviewFieldEdit(record, { ...action, newValue }, stamp, context);
  assert.equal(res.ok, true, res.reason);
  preserving(record, res.record, newValue);
});

for (const [name, edits, rec, ctx] of [
  ['stale text', { fullTextHash: '0'.repeat(64) }],
  ['missing text hash', { fullTextHash: undefined }],
  ['stale url', { oldValue: 'https://paper.example/old' }],
  ['same sibling address', { newValue: sibling.url }],
  ['tracking variant of sibling', { newValue: `${sibling.url}?utm_source=test` }],
  ['publisher query variant of sibling', { newValue: `${sibling.url}?eafs_enabled=false` }],
  ['another publisher', { newValue: 'https://other.example/review' }],
  ['archive of another publisher', { newValue: 'https://web.archive.org/web/20130602120000/https://other.example/review' }],
  ['floating archive', { newValue: `https://web.archive.org/web/*/${record.url}` }],
  ['missing evidence note', { description: '' }],
  ['missing sibling', {}, {}, { linkOnlySibling: null }],
  ['changed sibling url', {}, {}, { linkOnlySibling: { ...sibling, url: 'https://paper.example/changed' } }],
  ['another outlet sibling', {}, {}, { linkOnlySibling: { ...sibling, outletId: 'other' } }],
  ['same folder sibling', { siblingFile: 'fixture-2012/other.json' }],
  ['path escape', { siblingFile: '../elsewhere.json' }],
  ['empty text', {}, { fullText: '' }],
  ['locked record', {}, { _locked: true }],
  ['human pinned link', {}, { urlManualOverride: true }],
  ['wrong field', { field: 'assignedScore', newValue: 90 }],
  ['invalid mode', { linkOnly: 'true' }],
]) test(`refuses ${name} without mutating the input`, () => {
  const before = { ...record, ...rec };
  const snapshot = structuredClone(before);
  const res = applyReviewFieldEdit(before, { ...action, ...edits }, stamp, { ...context, ...ctx });
  assert.equal(res.ok, false, name);
  assert.deepEqual(before, snapshot);
});

test('executor persists only the link and approval; stale plans leave bytes untouched', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'link-only-'));
  const read = fs.readFileSync;
  try {
    for (const [file, data] of [[action.file, record], [action.siblingFile, sibling]]) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), JSON.stringify(data));
    }
    // Fail even if a dependency swallows the read error: no live-data reads in this guard.
    const liveReads = [];
    fs.readFileSync = function (file, ...args) {
      if (typeof file === 'string' && file.startsWith(path.resolve('data') + path.sep)) {
        liveReads.push(file); throw new Error('live data forbidden in this fixture');
      }
      return read.call(this, file, ...args);
    };
    const res = executeReviewFieldEditIn(root, action, stamp);
    assert.equal(res.ok, true, res.reason);
    const saved = read(path.join(root, action.file), 'utf8');
    preserving(record, JSON.parse(saved), action.newValue);
    assert.equal(executeReviewFieldEditIn(root, action, stamp).ok, false);
    assert.equal(read(path.join(root, action.file), 'utf8'), saved);
    assert.deepEqual(JSON.parse(read(path.join(root, action.siblingFile))), sibling);
    assert.deepEqual(liveReads, []);
  } finally {
    fs.readFileSync = read;
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('write boundary rejects forged or stale non-link fields even with force', () => {
  const { safeWriteReview } = require('../../scripts/lib/review-write-guard');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'link-only-boundary-'));
  try {
    for (const [file, data] of [[action.file, record], [action.siblingFile, sibling]]) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), JSON.stringify(data));
    }
    const target = path.join(root, action.file);
    const original = fs.readFileSync(target, 'utf8');
    const res = applyReviewFieldEdit(record, action, stamp, context);
    assert.equal(res.ok, true);
    for (const changed of [{ assignedScore: 99 }, { fullText: 'replacement' }, { wrongProduction: true }, { needsRefetch: true }]) {
      const written = safeWriteReview(target, { ...res.record, ...changed }, {
        force: true, approvedLinkOnly: { action, stamp, reviewTextsDir: root },
      });
      assert.equal(written.wrote, false);
      assert.equal(fs.readFileSync(target, 'utf8'), original);
    }
    fs.writeFileSync(path.join(root, action.siblingFile), JSON.stringify({ ...sibling, url: 'https://paper.example/moved' }));
    assert.equal(safeWriteReview(target, res.record, { approvedLinkOnly: { action, stamp, reviewTextsDir: root } }).wrote, false);
    assert.equal(fs.readFileSync(target, 'utf8'), original);
  } finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); }
});

test('preflight copies the named sibling and replays the real writer without touching its source', () => {
  const { preflight } = require('../../scripts/lib/preflight-review-fix-plan');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'link-only-preflight-'));
  try {
    for (const [file, data] of [[action.file, record], [action.siblingFile, sibling]]) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), JSON.stringify(data));
    }
    const plan = path.join(root, 'plan.json');
    fs.writeFileSync(plan, JSON.stringify({ issueNumber: 'bro-test', status: 'pending', plan: { actions: [action] } }));
    fs.writeFileSync(path.join(root, 'shows.json'), JSON.stringify({ shows: [] }));
    const logs = [];
    assert.equal(preflight([plan], { reviewTextsDir: root, coreDataDir: root, log: (m) => logs.push(m) }).failed, 0, logs.join('\n'));
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, action.file))), record);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, action.siblingFile))), sibling);
  } finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); }
});
