import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { fileWeeklyCard, fileListCard } = require('../../scripts/lib/catalog-gap-weekly-card');
const { proposeCatalogGapShows, findDisposition } = require('../../scripts/lib/catalog-gap-promote');

test('weekly catalogue card files a real verify command', () => {
  const calls = [];
  const exec = (cmd, args) => { calls.push(args); return { status: 0, stdout: '', stderr: '' }; };
  const plan = { week: '2026-W52', candidates: [{ title: 'Example', outlets: ['a', 'b'], firstReview: '2026-01-01', lastReview: '2026-01-02', urls: [] }], capped: [] };
  assert.equal(fileWeeklyCard(plan, exec).action, 'created');
  const args = calls[1];
  assert.ok(!args.includes('--no-verify'));
  assert.match(args[args.indexOf('--notes') + 1], /^VERIFY: node scripts\/catalog-gap-weekly\.js --verify$/m);
  calls.length = 0;
  fileListCard({ title: 'Other', notes: 'other', week: plan.week }, exec);
  assert.ok(calls[1].includes('--no-verify'));
});

test('trailing headline article finds a disposition while exact decisions win', () => {
  const decision = { decision: 'not-a-show' };
  const reports = ['a', 'b'].map((outletId, i) => ({ outletId, catalogGaps: [{ url: `https://example.org/${i}`, headline: `Every Kind of Light the ${i ? 'review' : 'show'}`, publishDate: '2026-06-01' }] }));
  const result = proposeCatalogGapShows(reports, [], { dispositions: { 'every kind of light': decision } });
  assert.equal(result.candidates.length, 0);
  assert.equal(result.skipped[0].phrase, 'every kind of light the');
  assert.equal(result.skipped[0].reason, 'already decided: not-a-show');
  const exact = { decision: 'other' };
  assert.equal(findDisposition({ 'every kind of light': decision, 'every kind of light the': exact }, 'every kind of light the'), exact);
  assert.equal(findDisposition({ 'every kind of light': decision }, 'every kind of light another'), undefined);
});
