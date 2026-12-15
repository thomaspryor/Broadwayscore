// BRO-9372: shows whose short title needs akaTitles are found weeks before opening, not the day before.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';

const require = createRequire(import.meta.url);
const { shortTitleAkaGaps, fixPlanCommand, decideShortTitleAkaAlert, CONDITION_KEY } = require('./short-title-aka-sweep.js');

const now = Date.parse('2026-12-15T12:00:00Z');
const bailey = { id: 'bill-bailey-vaudevillean-off-west-end-2026', title: 'Bill Bailey: Vaudevillean', status: 'upcoming', openingDate: '2026-12-16' };
const other = { id: 'hamlet-2026', title: 'Hamlet', status: 'upcoming', openingDate: '2026-12-20' };

test('a performer-name show without akaTitles is a gap (the BRO-9372 case)', () => {
  const { rows, errors } = shortTitleAkaGaps([bailey, other], { now });
  assert.deepEqual(errors, []);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, bailey.id);
  assert.equal(rows[0].lead, 'Bill Bailey');
});

test('the same show with akaTitles is clean', () => {
  assert.deepEqual(shortTitleAkaGaps([{ ...bailey, akaTitles: ['Bill Bailey'] }, other], { now }).rows, []);
});

test('window: too far out, long past, closed, or undated shows are skipped', () => {
  const shows = [
    { ...bailey, id: 'far', openingDate: '2027-03-01' },
    { ...bailey, id: 'past', openingDate: '2026-12-01' },
    { ...bailey, id: 'closed', status: 'closed' },
    { ...bailey, id: 'undated', openingDate: null },
  ];
  assert.deepEqual(shortTitleAkaGaps(shows, { now }).rows, []);
  assert.equal(shortTitleAkaGaps(shows, { now, days: 90 }).rows.map((r) => r.id).join(), 'far');
});

test('a one-word lead cannot be an alias, so it is not routed', () => {
  assert.deepEqual(shortTitleAkaGaps([{ ...bailey, title: 'Dolly: An Original Musical' }], { now }).rows, []);
});

test('fix plan command carries one edit per row', () => {
  const cmd = fixPlanCommand(shortTitleAkaGaps([bailey], { now }).rows, 'bro-1');
  assert.match(cmd, /--id=bro-1 /);
  assert.match(cmd, /'--edit=bill-bailey-vaudevillean-off-west-end-2026\.akaTitles=\["Bill Bailey"\]'/);
});

test('alert routes on rows and resolves when clean', () => {
  const d = decideShortTitleAkaAlert(shortTitleAkaGaps([bailey], { now }).rows);
  assert.equal(d.action, 'route');
  assert.equal(d.alert.conditionKey, CONDITION_KEY);
  assert.match(d.alert.description, /Bill Bailey/);
  assert.equal(decideShortTitleAkaAlert([]).action, 'resolve');
});

test('a show the coverage check throws on is an error, never clean', () => {
  const broken = { ...bailey, id: 'broken', get title() { throw new Error('bad title'); } };
  const { rows, errors } = shortTitleAkaGaps([broken], { now });
  assert.deepEqual(rows, []);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].id, 'broken');
});

test('a lead with a quote, apostrophe or $ survives shell quoting', () => {
  const lead = `Ma'am "Q" $HOME`;
  const cmd = fixPlanCommand([{ id: 'x-2026', lead }], 'bro-1').replace(/^node scripts\/new-fix-plan\.js/, "printf '%s\\n'");
  const args = execFileSync('bash', ['-c', cmd], { encoding: 'utf8' }).trim().split('\n');
  assert.ok(args.includes(`--edit=x-2026.akaTitles=${JSON.stringify([lead])}`), args.join(' | '));
});
