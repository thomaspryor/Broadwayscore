import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { gradeStability, recordAudienceGrades, unstableAudienceReason, WINDOW_MS, MAX_GAP_MS } = require('./grade-stability-guard');
const { makeVideo } = require('../social-autopost/video-run');
const { writeScoreCaptions } = require('../social-autopost/ai-captions');
const { retryFailedChannels, writeLedger } = require('../social-autopost/run');
const { MIN_AUDIENCE_REVIEWS } = require('./audience-grade');

const NOW = Date.parse('2026-12-09T18:00:00Z');
const HOUR = 3600e3;
const show = { id: 'galileo-2026', title: 'Galileo', category: 'broadway' };
const pub = score => ({ au: { score, sources: { showScore: { c: MIN_AUDIENCE_REVIEWS } } } });
const seen = (grade, hours, through = hours) => ({ grade, at: NOW - hours * HOUR, through: NOW - through * HOUR });
function context(score = 40, rows = [seen('B-', 48)]) {
  const ledger = { _meta: { audienceGradeHistory: { [show.id]: rows } }, posts: [] };
  return { shows: [show], slim: { [show.id]: pub(score) }, ledger, gradeLedgers: [ledger] };
}

test('two displayed grade steps block in either direction; one step is allowed', () => {
  for (const [before, after, skip] of [['B-', 'F', true], ['F', 'B-', true], ['B-', 'C', true], ['B-', 'C+', false], ['B', 'B-', false], ['A+', 'A-', true], ['B-', 'B-', false]]) {
    assert.equal(gradeStability(after, [seen(before, 48)], NOW).skip, skip, `${before} -> ${after}`);
  }
});

test('compares the 48h boundary and holds a temporary drop after recovery', () => {
  assert.equal(gradeStability('B-', [seen('B-', 50, 47), seen('F', 24), seen('B-', 1)], NOW).skip, true);
  assert.equal(gradeStability('F', [seen('B-', 50), seen('F', 49, 0)], NOW).skip, false, 'a change already older than 48h has expired');
  assert.equal(gradeStability('F', [seen('B-', 48)], NOW).skip, true, 'exactly 48h is included');
});

test('missing, stale, malformed and future history never invent a grade change', () => {
  for (const rows of [undefined, {}, [], [seen('B-', 55)], [seen('B-', -1)], [{ grade: 'B-', at: 'yesterday', through: NOW }], [{ grade: 'Z', at: NOW - HOUR, through: NOW - HOUR }]]) {
    assert.deepEqual(gradeStability('F', rows, NOW), { skip: false, status: 'no-history' });
  }
  assert.deepEqual(gradeStability(null, [seen('B-', 1)], NOW), { skip: false, status: 'no-grade' });
});

test('observations survive ledger serialization, coalesce, prune, and retain the boundary', () => {
  const ctx = context(70, []);
  for (let h = 60; h >= 0; h -= 3) recordAudienceGrades(ctx.ledger, ctx.shows, ctx.slim, NOW - h * HOUR);
  let rows = JSON.parse(JSON.stringify(ctx.ledger))._meta.audienceGradeHistory[show.id];
  assert.equal(rows.length, 1);
  assert.equal(rows[0].through, NOW);
  ctx.slim[show.id] = pub(40);
  recordAudienceGrades(ctx.ledger, ctx.shows, ctx.slim, NOW + HOUR);
  rows = ctx.ledger._meta.audienceGradeHistory[show.id];
  assert.equal(gradeStability('F', rows, NOW + HOUR).skip, true);
  recordAudienceGrades(ctx.ledger, ctx.shows, ctx.slim, NOW + WINDOW_MS + MAX_GAP_MS + 2 * HOUR);
  assert.equal(ctx.ledger._meta.audienceGradeHistory[show.id].length, 1);
  assert.equal(gradeStability('F', ctx.ledger._meta.audienceGradeHistory[show.id], NOW + WINDOW_MS + MAX_GAP_MS + 2 * HOUR).skip, false);
});

test('missing grades and low sample counts are not saved as F observations', () => {
  const ctx = context(null, []);
  recordAudienceGrades(ctx.ledger, ctx.shows, ctx.slim, NOW);
  assert.deepEqual(ctx.ledger._meta.audienceGradeHistory, {});
  ctx.slim[show.id] = { au: { score: 40, sources: { showScore: { c: 1 } } } };
  recordAudienceGrades(ctx.ledger, ctx.shows, ctx.slim, NOW);
  assert.deepEqual(ctx.ledger._meta.audienceGradeHistory, {});
});

test('text observations persist with posts but never trigger an idle site deployment', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grade-stability-ledger-'));
  try {
    const file = path.join(dir, 'ledger.json');
    const ctx = context(70, []);
    writeLedger(ctx.ledger, file);
    const before = fs.readFileSync(file, 'utf8');
    recordAudienceGrades(ctx.ledger, ctx.shows, ctx.slim, NOW);
    writeLedger(ctx.ledger, file);
    assert.equal(fs.readFileSync(file, 'utf8'), before);
    ctx.ledger.posts.push({ showId: show.id });
    writeLedger(ctx.ledger, file);
    assert.equal(JSON.parse(fs.readFileSync(file))._meta.audienceGradeHistory[show.id][0].grade, 'B-');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('both video formats skip before art, voice or rendering and log the grade change', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grade-stability-video-'));
  try {
    for (const fmt of ['reveal', 'compare']) {
      const logs = [];
      let calls = 0;
      const result = makeVideo({ show, fmt }, ['youtube'], path.join(dir, fmt), {
        ctx: context(), now: NOW, logSkip: m => logs.push(m), runStep: () => { calls++; throw new Error('render should not run'); },
      });
      assert.equal(result, null);
      assert.equal(calls, 0);
      assert.equal(fs.existsSync(path.join(dir, fmt)), false);
      assert.match(logs.join('\n'), /skipped galileo-2026: audience grade B- -> F: 5 grade steps within 48h/);
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a stable video still reaches the actual rendering orchestrator', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grade-stability-stable-'));
  try {
    const calls = [];
    const result = makeVideo({ show, fmt: 'compare', london: { id: 'london' } }, ['youtube'], dir, {
      ctx: context(70), now: NOW, runStep: (_cmd, args) => {
        calls.push(args[0]);
        if (args[0] === 'compare-make.js') fs.writeFileSync(path.join(dir, 'compare.plan.json'), JSON.stringify({ review: { pass: true } }));
        if (args[0] === 'render.js') fs.writeFileSync(path.join(dir, 'compare-youtube.mp4'), 'test');
        return '';
      },
    });
    assert.ok(result.files.youtube);
    assert.deepEqual(calls, ['fetch-art.js', 'compare-make.js', 'tts.js', 'render.js']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a comparison is held when only its other production changed', () => {
  const ctx = context(70);
  ctx.slim.london = pub(40);
  ctx.gradeLedgers.push({ _meta: { audienceGradeHistory: { london: [seen('B-', 47)] } } });
  const logs = [];
  assert.equal(makeVideo({ show, fmt: 'compare', london: { id: 'london' } }, [], 'unused', {
    ctx, now: NOW, logSkip: m => logs.push(m), runStep: () => assert.fail('no paid work'),
  }), null);
  assert.match(logs.join('\n'), /skipped london:/);
});

test('text captions use the same guard before paid calls, cached drafts or template fallback', async () => {
  for (const deadline of [Infinity, 1]) {
    const logs = [];
    let calls = 0;
    const result = await writeScoreCaptions({ show }, context(), NOW, {
      deadline, log: m => logs.push(m), cache: { [show.id]: { captions: { facebook: 'Audiences give it an F' } } },
      writer: async () => { calls++; }, checker: async () => { calls++; },
    });
    assert.equal(result.captions, null);
    assert.equal(result.meta.writer, 'skipped');
    assert.equal(calls, 0);
    assert.match(logs.join('\n'), /skipped.*B- -> F/);
  }
});

test('cached text retries are held without consuming an attempt or contacting Buffer', async () => {
  const ctx = context();
  const entry = { type: 'score', showId: show.id, dueAt: new Date(NOW).toISOString(), attempts: 1,
    channels: {}, errors: { twitter: 'outage' }, pending: { twitter: 'Audiences give it an F' } };
  ctx.ledger.posts.push(entry);
  let calls = 0;
  const buffer = { findExistingPost: async () => { calls++; return null; }, createImagePost: async () => { calls++; return { id: 'bad' }; } };
  assert.equal(await retryFailedChannels(ctx.ledger, [{ key: 'twitter', network: 'twitter', set: 'broadway' }], buffer, NOW, [], [show], () => {}, ctx), 0);
  assert.equal(calls, 0);
  assert.equal(entry.attempts, 1);
  assert.ok(entry.pending.twitter);
});

test('video and text lanes share observations; absent history is logged explicitly', () => {
  const ctx = context();
  ctx.gradeLedgers = [{ _meta: {} }, ctx.ledger];
  assert.match(unstableAudienceReason([show.id], ctx, NOW, () => {}), /B- -> F/);
  const logs = [];
  assert.equal(unstableAudienceReason([show.id], context(70, []), NOW, m => logs.push(m)), null);
  assert.match(logs.join('\n'), /comparison unavailable/);
});
