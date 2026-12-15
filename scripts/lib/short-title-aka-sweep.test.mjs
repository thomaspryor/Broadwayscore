// BRO-9372: shows whose short title needs akaTitles are found weeks before opening, not the day before.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';

const require = createRequire(import.meta.url);
// The matchers read shows.json (press-name registry): point them at an empty fixture so no live row decides a result.
process.on('exit', require('./shows-json-fixture.js').useShowsFixture([]));
const { shortTitleAkaGaps, fixPlanCommand, decideShortTitleAkaAlert, CONDITION_KEY } = require('./short-title-aka-sweep.js');

const now = Date.parse('2026-12-15T12:00:00Z');
// A fictitious performer (no shows.json or press-name entry), so the result never depends on live data; the
// shape is the BRO-9372 one ("Bill Bailey: Vaudevillean").
const bailey = { id: 'zed-quillfeather-vaudevillean-off-west-end-2026', title: 'Zed Quillfeather: Vaudevillean', status: 'upcoming', openingDate: '2026-12-16' };
const other = { id: 'hamlet-2026', title: 'Hamlet', status: 'upcoming', openingDate: '2026-12-20' };

test('a performer-name show without akaTitles is a gap (the BRO-9372 case)', () => {
  const { rows, errors } = shortTitleAkaGaps([bailey, other], { now });
  assert.deepEqual(errors, []);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, bailey.id);
  assert.equal(rows[0].lead, 'Zed Quillfeather');
});

test('the same show with akaTitles is clean', () => {
  assert.deepEqual(shortTitleAkaGaps([{ ...bailey, akaTitles: ['Zed Quillfeather'] }, other], { now }).rows, []);
});

test('window: too far out, long past, closed, or undated shows are skipped', () => {
  const shows = [
    { ...bailey, id: 'far', openingDate: '2027-03-01' },
    { ...bailey, id: 'past', openingDate: '2026-12-13' },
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
  assert.match(cmd, /'--id=bro-1' /);
  assert.match(cmd, /'--edit=zed-quillfeather-vaudevillean-off-west-end-2026\.akaTitles=\["Zed Quillfeather"\]'/);
});

test('alert routes on rows and resolves when clean', () => {
  const d = decideShortTitleAkaAlert(shortTitleAkaGaps([bailey], { now }).rows);
  assert.equal(d.action, 'route');
  assert.equal(d.alert.conditionKey, CONDITION_KEY);
  assert.match(d.alert.description, /Zed Quillfeather/);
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

test('open shows are out of the sweep (their reviews are in; an alias then only adds noise)', () => {
  assert.equal(shortTitleAkaGaps([{ ...bailey, status: 'open', openingDate: '2026-12-15' }], { now }).rows.length, 0);
  assert.equal(shortTitleAkaGaps([{ ...bailey, status: 'previews', openingDate: '2026-12-15' }], { now }).rows.length, 1);
});

test('the generated edit keeps aliases the show already has', () => {
  const withAka = { ...bailey, akaTitles: ['Vaudevillean'] };
  const { rows } = shortTitleAkaGaps([withAka], { now });
  assert.equal(rows.length, 1);
  assert.match(fixPlanCommand(rows, 'bro-1'), /akaTitles=\["Vaudevillean","Zed Quillfeather"\]/);
});

test('a non-numeric window is refused, not widened to every future show', () => {
  assert.throws(() => shortTitleAkaGaps([bailey], { now, days: NaN }), /days must be/);
});

test("shows.json's { shows } wrapper is read; a non-list is refused, never an empty clean result", () => {
  assert.equal(shortTitleAkaGaps({ _meta: {}, shows: [bailey] }, { now }).rows.length, 1);
  assert.throws(() => shortTitleAkaGaps({}, { now }), /shows must be/);
  assert.throws(() => shortTitleAkaGaps(null, { now }), /shows must be/);
});
