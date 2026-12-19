// Tom's standing rules for the money email (scripts/money-monthly/owner-rules.js): each rule fails on the
// kind of draft Tom sent back, and the real renderer's output passes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const R = require('../../scripts/money-monthly/owner-rules.js');

const ids = (html, issue, h) => new Set(R.checkEmail(html, issue, h).map((p) => p.id));
const lead = (t) => `<div style="color:#a3a3b8;font-size:13px;line-height:1.5;padding:10px 0 2px">${t}</div>`;

test('red: each note Tom gave is caught', () => {
  const cases = [
    ['no-caveats', 'Capital uses our estimate where a show never disclosed one, so seasons compare like for like.'],
    ['no-caveats', lead('Commercial shows, by the season they opened (a season starts the week after Memorial Day).')],
    ['short-leads', lead('one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen')],
    ['no-em-dash', 'a — b'],
    ['whole-big-numbers', '<div>$980.6M</div>'],
    ['whole-big-numbers', '<div>from $1.04B last season</div>'],
    ['whole-big-numbers', '<div>7.79M</div>'],
    ['capitalized-designations', 'Likely outcome: <span>flop</span>'],
    ['square-thumbnails', '<img src="https://broadwayscorecard.com/images/shows/x/poster.webp" width="48" height="72">'],
    ['months-short', 'Dec 2026 after 21 months'],
    ['running-not-recouped-bold', 'Every other running show ... Still running and not recouped.'],
    ['content-first', '<div>Capitalization: money raised to open a show.</div><div>This season vs last season</div>'],
    ['season-table-first', '<div>Recouped</div>x<div>This season vs last season</div><td>Still running</td>'],
    // Owner (Dec 18): "How did this stupid caveat language sneak in again?!"
    ['no-caveats', '<div>Each show counts in one row, so the rows add up to the shows opened.</div>'],
    ['no-caveats', '<div>A show that has recouped counts as recouped even if it is still open.</div>'],
    ['no-caveats', '<div>Some shows count in more than one of these reasons, so they do not add up to $63M.</div>'],
    // Dec 18 full audit: each class the audit found.
    ['swing-why', '<b>Wicked alone fell $29M.</b> <span>It played every week of both seasons, so the change is price: its average ticket fell from $149 to $98.</span>'],
    ['season-table-commercial', '<div>This season vs last season</div><td>Opened</td><td>12</td>'],
    ['group-labels-true', '<td>New shows with no set closing date</td>'],
    ['why-by-show-group', '<div>Why gross is down $63M from last season</div><td>Shows running in both seasons</td><td>New shows</td><td>Shows that closed</td>'],
    // Owner (Dec 17): "Now you added a wall of text again".
    ['why-by-show-group', '<div>Why gross is down $63M from last season</div><table><tr><td>&bull;</td><td><b>Crowds held.</b> ' + 'Long runners took in $77M less than last season because Wicked fell and several shows closed early this year. '.repeat(3) + '</td></tr></table><div>By how long shows have been running</div><td>Long runners (third season or later)</td>'],
  ];
  for (const [id, html] of cases) assert.ok(ids(html).has(id), `${id} should fire on: ${html}`);
  const twice = '<a href="https://broadwayscorecard.com/show/x?u=1" style="color:#f5e6d3;text-decoration:none;font-weight:600;font-size:16px">X</a>';
  assert.ok(ids(twice + twice).has('no-repeats'));
  // Owner (Dec 18): "Should we add a personal note at the end?"
  assert.ok(ids('<div>You signed up for the Profitability Scorecard.</div>').has('personal-note'));
  assert.ok(!ids('let me know.<br><br>Together we&rsquo;re making sense of making cents-on-the-dollar on Broadway,<br>Tom</div><div>You signed up for the Profitability Scorecard.</div>').has('personal-note'));
  assert.ok(ids('<span style="text-transform:uppercase">Recouped</span>', { sections: { recoupments: [1, 2] } }).has('recouped-pills'));
});

test('green: allowed figures pass', () => {
  const ok = '<div>$981M</div><div>$85.1M</div><div>7,792,000</div><div>Weekly cost ~$1.1M</div><div>$45.7M</div>'
    + '<img src="https://broadwayscorecard.com/images/shows/x/thumbnail.webp" width="56" height="56">Likely outcome: <b>Flop</b>';
  const got = ids(ok + '<div>Why gross is down $63M from last season</div><table><tr><td>&bull;</td><td><b>Crowds held, prices fell.</b> Tickets sold &minus;1%; the average ticket went from $133 to $126.</td></tr></table><div>By how long shows have been running</div><td>Long runners (third season or later)</td><td>New limited runs</td>');
  assert.ok(!got.has('why-by-show-group'), 'show-group breakdown passes');
  for (const id of ['whole-big-numbers', 'square-thumbnails', 'capitalized-designations', 'no-caveats']) assert.ok(!got.has(id), `${id} fired on allowed copy`);
});

test('the closing-outcome rule needs a likely outcome on a closing, unrecouped show with an estimate', () => {
  const issue = { window: { end: '2026-12-16' }, sections: { estimates: [{ slug: 'g', title: 'G', closes: '2027-01-10', site: { range: '~0%' } }], recoupments: [] }, closingWatch: [], closingUnrecouped: [], atRisk: [] };
  const commercial = { g: { designation: 'TBD', modelRecoupmentPct: [-15, -11, -8], capitalization: 20e6 } };
  const card = (meta) => `<a href="https://broadwayscorecard.com/show/g?utm=1" style="color:#fff;text-decoration:none;font-weight:600;font-size:16px">G</a><div>${meta}</div>`;
  assert.ok(ids(card('Closes Jan 10, 2027'), issue, { commercial }).has('closing-outcome'), 'row without the line fails');
  assert.ok(ids('', issue, { commercial }).has('closing-outcome'), 'a show missing from the email fails');
  assert.ok(!ids(card('Closes Jan 10, 2027 Likely outcome: <b>Flop</b>'), issue, { commercial }).has('closing-outcome'));
});

test('Dec 16 round 2: trailing .0 and "estimates are ours" are refused', () => {
  assert.ok(ids('<div>Capitalization $17.0M</div>').has('whole-big-numbers'));
  assert.ok(ids('<div>Estimates are ours, built from filings.</div>').has('no-caveats'));
  assert.ok(!ids('<div>Capitalization $17M and $17.5M</div>').has('whole-big-numbers'));
});
