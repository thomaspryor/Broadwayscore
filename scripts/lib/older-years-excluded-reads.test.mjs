// LIVE-DATA-LANE: asserts on committed data/pending-fixes/bro-7660*.json plans
/**
 * BRO-7660: every older-years review the gap audit listed as an automated exclusion has
 * been read and is cleared or confirmed with a reason in a landed plan (or needed no edit,
 * or has no text to read, each with its reason).
 * Run: node --test scripts/lib/older-years-excluded-reads.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { undecidedRows, decisionsFromPlans } = require('./older-years-excluded-reads.js');
const { rows } = require('./fixtures/older-years-excluded-reads.json');

const planDir = new URL('../../data/pending-fixes/', import.meta.url);
const plans = fs.readdirSync(planDir).filter((f) => /^bro-7660(-[a-z-]+)?\.json$/.test(f))
  .map((f) => JSON.parse(fs.readFileSync(new URL(f, planDir), 'utf8')));

test('every frozen older-years row is decided with a reason', () => {
  assert.equal(rows.length, 166);
  assert.deepEqual(undecidedRows(rows, plans), []);
});

test('rows with no text to read stay the named few', () => {
  assert.deepEqual(rows.filter((r) => r.noEdit === 'no-stored-text').map((r) => r.file), [
    'sweat-off-broadway-2016/deadline--jeremy-gerard.json',
    'sweat-off-broadway-2016/newsday--linda-winer.json',
    'the-play-that-goes-wrong-off-broadway-2019/theater-news-online--brian-scott-lipton.json',
  ]);
});

const edit = (field, newValue) => ({ type: 'review-field-edit', file: 's/a.json', field, newValue });
const plan = (issueNumber, createdAt, actions, status = 'applied') => ({ issueNumber, createdAt, status, plan: { actions } });
const row = { file: 's/a.json', decision: 'cleared', plan: 'p2', reason: 'body reviews this production' };

test('a missing plan, a rejected plan, a contradicting later plan or a missing reason is a problem', () => {
  const keep = plan('p1', '2026-01-01', [edit('wrongProduction', true)]);
  const clear = plan('p2', '2026-01-02', [edit('wrongProduction', false)]);
  assert.deepEqual(undecidedRows([row], [clear, keep]), []);
  assert.equal(undecidedRows([row], []).length, 1);
  assert.equal(undecidedRows([row], [{ ...clear, status: 'rejected' }]).length, 1);
  assert.equal(undecidedRows([row], [clear, { ...keep, createdAt: '2026-01-03' }]).length, 1);
  assert.equal(undecidedRows([{ ...row, reason: '' }], [clear]).length, 1);
  assert.equal(decisionsFromPlans([keep, clear])['s/a.json'].decision, 'cleared');
  // A later manual clear lifts an earlier keep, and a later keep lifts an earlier clear.
  const marker = plan('p3', '2026-01-04', [edit('wrongProductionManualClear', true)]);
  assert.equal(decisionsFromPlans([marker, keep])['s/a.json'].decision, 'cleared');
  assert.equal(decisionsFromPlans([marker, { ...keep, createdAt: '2026-01-05' }])['s/a.json'].decision, 'confirmed');
});

test('a no-edit row cannot claim an outcome its category does not support', () => {
  const r = { file: 's/a.json', noEdit: 'no-stored-text', reason: 'nothing stored to read' };
  assert.deepEqual(undecidedRows([{ ...r, decision: 'undecidable' }], []), []);
  assert.equal(undecidedRows([{ ...r, decision: 'cleared' }], []).length, 1);
});
