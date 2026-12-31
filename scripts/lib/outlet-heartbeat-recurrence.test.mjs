// BRO-7758 third pass: one test per cause that brought "outlet-heartbeat red
// flags" cards back after the first two fixes. Frozen fixtures, no live data.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  updateHeartbeatState, getActionableOutletRows, isIncidentalRow, ackDocForRows, dropLapsedAcks, stampAckSilence, baselineKeysToWrite,
} = require('./outlet-heartbeat-state.js');
const { activeBaselineKeys, buildBaseline } = require('./baseline-ttl.js');
const { missesNeededForCoverage } = require('./outlet-cadence.js');

const red = (extra = {}) => ({ outletId: 'people', market: 'broadway', status: 'red', silentDays: 50, thresholdDays: 45, ...extra });
const run = (dates) => dates.reduce((acc, [iso, row]) => {
  const r = updateHeartbeatState(acc.state, [row], iso);
  return { state: r.state, fired: acc.fired + r.newlyActionable.length };
}, { state: {}, fired: 0 });

describe('the red streak counts weeks, not runs (BRO-9235)', () => {
  test('four runs in five days (real dates 2026-12-07..11) stay at streak 1 and alert nobody', () => {
    const { state, fired } = run(['2026-12-07T22:40:13Z', '2026-12-09T09:44:01Z', '2026-12-10T09:25:35Z', '2026-12-11T09:20:39Z'].map((d) => [d, red()]));
    assert.equal(state['people::broadway'].redStreak, 1);
    assert.equal(fired, 0);
    assert.deepEqual(getActionableOutletRows([red()], state, new Set()).actionable, []);
  });

  test('daily reruns do not postpone the second week either', () => {
    const days = Array.from({ length: 8 }, (_, i) => [new Date(Date.UTC(2026, 11, 7 + i, 12)).toISOString(), red()]);
    const { state, fired } = run(days);
    assert.equal(state['people::broadway'].redStreak, 2);
    assert.equal(fired, 1);
  });

  test('two real weekly runs under 7 days apart (late cron, then an on-time one) count as two weeks', () => {
    const { state } = run([['2026-12-28T19:55:43Z', red()], ['2027-01-04T09:10:00Z', red()]]);
    assert.equal(state['people::broadway'].redStreak, 2);
  });

  test('state written before countedAt existed falls back to lastCheckedAt', () => {
    const prev = { 'people::broadway': { redStreak: 1, lastStatus: 'red', lastCheckedAt: '2026-12-28T19:55:43Z' } };
    const mid = updateHeartbeatState(prev, [red()], '2026-12-30T09:00:00Z').state;
    assert.equal(mid['people::broadway'].redStreak, 1);
    assert.equal(updateHeartbeatState(mid, [red()], '2027-01-04T09:10:00Z').state['people::broadway'].redStreak, 2);
  });
});

describe('an ack follows the silence it was given for', () => {
  const key = 'amny::broadway';
  const doc = { keys: [key], entries: { [key]: { timestamp: '2026-12-12T12:42:14Z', ttlDays: 90, lastReviewDate: '2026-10-19' } } };
  const active = (row, now) => activeBaselineKeys(ackDocForRows(doc, row ? [row] : []), Date.parse(now)).has(key);
  const row = (lastReviewDate) => ({ outletId: 'amny', market: 'broadway', lastReviewDate });

  test('same silence: still acked after 90 days, so nothing refiles the same verdict', () => {
    assert.equal(active(row('2026-10-19'), '2027-03-15T00:00:00Z'), true);
  });
  test('same silence is bounded: not acked after a year', () => {
    assert.equal(active(row('2026-10-19'), '2027-12-20T00:00:00Z'), false);
  });
  test('outlet published after the ack: the ack lapses at once, a new break can alert', () => {
    assert.equal(active(row('2026-11-23'), '2026-12-20T00:00:00Z'), false);
  });
  test('a pair missing from this run keeps the plain 90-day ack', () => {
    assert.equal(active(null, '2026-12-20T00:00:00Z'), true);
    assert.equal(active(null, '2027-03-15T00:00:00Z'), false);
  });
  test('writing the baseline for one pair does not re-ack the new silence of another', () => {
    // amny resumed 2026-11-23, then went quiet-red again; an operator writes the baseline for people.
    const amny = { ...row('2026-11-23'), status: 'red', silentDays: 60, thresholdDays: 45, coverageRate: 0.3, windowOpenings: 40, missedOpenings: 5, missesNeeded: 20 };
    const people = red({ lastReviewDate: '2026-10-21' });
    const state = { [key]: { redStreak: 2 }, 'people::broadway': { redStreak: 2 } };
    const prev = dropLapsedAcks(doc, [amny, people]);
    assert.deepEqual(baselineKeysToWrite([amny, people], state, new Set(prev.keys)), ['people::broadway']);
    const same = { ...amny, lastReviewDate: '2026-10-19' };
    assert.deepEqual(dropLapsedAcks(doc, [same]), doc);
  });
  test('stampAckSilence: new acks take the current silence, kept acks keep theirs', () => {
    const { doc: next } = buildBaseline([key, 'people::broadway'], doc, { nowMs: Date.parse('2026-12-31T00:00:00Z') });
    stampAckSilence(next, doc, [row('2026-10-25'), { outletId: 'people', market: 'broadway', lastReviewDate: '2026-10-21' }]);
    assert.equal(next.entries[key].lastReviewDate, '2026-10-19');
    assert.equal(next.entries['people::broadway'].lastReviewDate, '2026-10-21');
  });
});

describe('pairs that never covered the market, and chance misses, do not alert', () => {
  test('incidental: 2 of 168 openings, or under 5%; a small window or real coverage is not', () => {
    assert.equal(isIncidentalRow({ coverageRate: 0.018, windowOpenings: 168 }), true); // nysr west-end
    assert.equal(isIncidentalRow({ coverageRate: 0.024, windowOpenings: 165 }), true); // nypost west-end
    assert.equal(isIncidentalRow({ coverageRate: 0.079, windowOpenings: 36 }), true); // indiewire broadway, 2 shows
    assert.equal(isIncidentalRow({ coverageRate: 0.143, windowOpenings: 5 }), false);
    assert.equal(isIncidentalRow({ coverageRate: 0.253, windowOpenings: 85 }), false); // dailybeast off-broadway
    assert.equal(isIncidentalRow({ coverageRate: null, windowOpenings: 1 }), false);
  });
  test('an outlet that resumed by itself stayed inside its miss budget (timeout: 17 misses)', () => {
    assert.ok(missesNeededForCoverage(0.3) > 17, String(missesNeededForCoverage(0.3)));
    assert.ok(missesNeededForCoverage(0.9) <= 3, 'a high-coverage outlet still alerts after 3 misses');
  });
});

describe('a fetch that never answers cannot end the audit quietly (BRO-6698)', () => {
  test('scraper.js: a Bright Data connection dropped mid-body settles instead of hanging', () => {
    // Child process: fake key, every https call sent to a local server, so nothing real or paid is reached.
    const code = `
      const http = require('http'), https = require('https');
      const server = http.createServer((q, r) => { r.writeHead(200, { 'content-length': 100000 }); r.write('<html>'); setTimeout(() => { r.socket.destroy(); server.close(); }, 50); });
      server.listen(0, '127.0.0.1', async () => {
        const to = (url, opts, cb) => http.request({ host: '127.0.0.1', port: server.address().port, method: 'POST', timeout: 5000 }, cb);
        https.request = to; https.get = (...a) => { const q = to(...a); q.end(); return q; };
        const { fetchWithBrightData } = require(${JSON.stringify(require.resolve('./scraper.js'))});
        await fetchWithBrightData('https://example.invalid/a').then(() => {}, () => {});
        console.log('SETTLED'); process.exit(0);
      });`;
    const ledger = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bro7758-')), 'ledger.jsonl'); // never the real spend ledger
    const r = spawnSync(process.execPath, ['-e', code], {
      encoding: 'utf8',
      timeout: 30000,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, BRIGHTDATA_TOKEN: 'fake', BRIGHTDATA_ZONE: 'fake', SCRAPINGBEE_API_KEY: '', SCRAPINGDOG_API_KEY: '', SCRAPER_SPEND_LEDGER_PATH: ledger },
    });
    fs.rmSync(path.dirname(ledger), { recursive: true, force: true });
    assert.match(r.stdout, /SETTLED/, `never settled (exit ${r.status}): ${r.stdout.slice(-300)}${r.stderr.slice(-300)}`);
  });

  test('every response body reader in scraper.js listens for a dropped connection', () => {
    const src = fs.readFileSync(new URL('./scraper.js', import.meta.url), 'utf8');
    const ends = (src.match(/\bres2?\.on\('end'/g) || []).length;
    const errors = (src.match(/\bres2?\.on\('error'/g) || []).length;
    assert.ok(ends > 0);
    assert.equal(errors, ends);
  });

  const child = (body) => spawnSync(process.execPath, ['-e', `const g=require(${JSON.stringify(require.resolve('./unfinished-exit-guard.js'))}).armUnfinishedExitGuard('demo');(async()=>{${body}})();`], { encoding: 'utf8' });
  test('exit guard: a promise that never settles exits 1 and says so', () => {
    const r = child('await new Promise(()=>{});g.done();');
    assert.equal(r.status, 1);
    assert.match(r.stderr, /::error::demo stopped before finishing/);
  });
  test('exit guard: a finished run exits 0; an existing failure code is kept', () => {
    assert.equal(child('await 1;g.done();').status, 0);
    assert.equal(child('process.exit(3);').status, 3);
  });

  test('the weekly audit computes the heartbeat before it scrapes, and arms the guard', () => {
    const src = fs.readFileSync(new URL('../audit-critic-coverage.js', import.meta.url), 'utf8');
    const main = src.slice(src.indexOf("armUnfinishedExitGuard('audit-critic-coverage')"));
    assert.ok(main.indexOf('await runOutletHeartbeat()') > 0);
    assert.ok(main.indexOf('await runOutletHeartbeat()') < main.indexOf('await runBatch()'));
  });

  test('the workflow commits the heartbeat even when the audit step fails', () => {
    const yml = fs.readFileSync(new URL('../../.github/workflows/audit-critic-coverage.yml', import.meta.url), 'utf8');
    const at = yml.indexOf('- name: Commit and push audit reports');
    const step = yml.slice(at, yml.indexOf('\n      - name:', at + 1));
    assert.match(step, /outlet-heartbeat-state\.json/);
    assert.match(step.slice(0, step.indexOf('run:')), /if: always\(\)/);
  });
});
