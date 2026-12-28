import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const require = createRequire(import.meta.url);
const { fileWeeklyCard, fileListCard } = require('../../scripts/lib/catalog-gap-weekly-card');
const { verifyHandled, heldNow } = require('../../scripts/catalog-gap-weekly');
const { proposeCatalogGapShows, findDisposition } = require('../../scripts/lib/catalog-gap-promote');
const { evaluateVerifiability, isSafeCheckCommand } = require('../../scripts/lib/verify-gate');

test('weekly catalogue card files a real verify command', () => {
  const calls = [];
  const exec = (cmd, args) => { calls.push(args); return { status: 0, stdout: '', stderr: '' }; };
  const plan = { week: '2026-W52', candidates: [{ title: 'Example', outlets: ['a', 'b'], firstReview: '2026-01-01', lastReview: '2026-01-02', urls: [] }], capped: [] };
  assert.equal(fileWeeklyCard(plan, exec).action, 'created');
  const args = calls[1];
  assert.ok(!args.includes('--no-verify'));
  const notes = args[args.indexOf('--notes') + 1];
  assert.match(notes, /^VERIFY: node scripts\/catalog-gap-weekly\.js --verify$/m);
  const gate = evaluateVerifiability(notes);
  assert.equal(gate.armed, true);
  assert.equal(gate.cmd, 'node scripts/catalog-gap-weekly.js --verify');
  // BRO-10020: gather does not search every census outlet, so the card must say to ingest missed URLs.
  assert.match(notes, /ingest each evidence URL below[\s\S]*ingest-review-from-url\.js/);
  calls.length = 0;
  fileListCard({ title: 'Other', notes: 'other', week: plan.week }, exec);
  assert.ok(calls[1].includes('--no-verify'));
});

test('weekly catalogue safe form allows only the read-only verify command', () => {
  const command = 'node scripts/catalog-gap-weekly.js';
  assert.equal(isSafeCheckCommand(`${command} --verify`), true);
  for (const suffix of ['', ' --card', ' --verify --out=x', ' --verify --card', ' --card --verify', ' --verify --dry-run']) {
    assert.equal(isSafeCheckCommand(command + suffix), false, command + suffix);
  }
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

test('a blind week or titles over the cap do not verify', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-gap-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const out = path.join(dir, 'weekly.json');
  const shows = path.join(dir, 'shows.json');
  fs.writeFileSync(shows, '[]');
  const run = (health, capped = []) => {
    fs.writeFileSync(out, JSON.stringify({ candidates: [], capped, health }));
    return verifyHandled({ out, shows, dispositions: path.join(dir, 'none.json') }).ok;
  };
  assert.equal(run({ ok: false, problems: ['no reports read'] }), false);
  assert.equal(run(undefined), false);
  assert.equal(run({ ok: true, problems: [] }), true);
  assert.equal(run({ ok: true, problems: [] }, [{ title: 'Left over' }]), false);
  assert.equal(findDisposition({}, 'constructor'), undefined);
});

test('an added show is handled despite a trailing "the" or a December opening', () => {
  const c = { phrase: 'every kind of light the', firstReview: '2026-01-05' };
  assert.equal(heldNow(c, [{ title: 'Every Kind of Light', openingDate: '2025-12-20' }]), true);
  assert.equal(heldNow(c, [{ title: 'Every Kind of Light', openingDate: '2024-03-01' }]), false);
});
