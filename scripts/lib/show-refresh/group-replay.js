'use strict';
/**
 * BRO-9013: replay several shows' real press-night review waves through the lane's store-refresh ports AND a model of
 * publish-show-refresh.yml's concurrency group (one running run, one pending; a newer pending run cancels the older),
 * with the 10-minute schedule backstop and the lane carry (lane-carry.js) applied at each run start. Discrete events on
 * a fake clock: no gh call, no network, no write.
 *
 * A lane write is LOST when GitHub cancels it and the next run that starts after that does not publish its shows
 * (before BRO-9013 only the lane write itself passed `--only=<show>`, so the show waited for the 15-minute watchdog).
 */
const carry = require('./lane-carry');
const { createStoreRefreshPort, WATCHDOG_MS } = require('../opening-night-lane/store-refresh-port');

const RUN_MS = 271 * 1000; // p90 of the last 40 successful publish-show-refresh runs (2026-12-08: p50 166s, max 463s)
const BACKSTOP_MS = 10 * 60 * 1000;

const field = (args, k) => { const a = args.find((x, i) => args[i - 1] === '-f' && x.startsWith(`${k}=`)); return a ? a.slice(k.length + 1) : ''; };

/**
 * @param {{shows:Array<{showId:string, times:number[]}>, useCarry?:boolean, runMs?:number, backstopMs?:number}} o
 *   times: each review's landing time (ms); every landing is one deploy() call (the worst case)
 */
async function replayGroup({ shows, useCarry = true, runMs = RUN_MS, backstopMs = BACKSTOP_MS }) {
  let t = Math.min(...shows.flatMap((s) => s.times)) - 60 * 1000;
  const end = Math.max(...shows.flatMap((s) => s.times)) + 2 * WATCHDOG_MS + 2 * runMs;
  const queue = []; // {at, seq, fn}
  let seq = 0;
  const at = (when, fn) => queue.push({ at: when, seq: ++seq, fn });
  const runs = [];
  let running = null;
  let pending = null;
  let id = 0;
  const landed = {}; // show -> [{key, at}]
  const publishedAt = {}; // key -> first time a finished run published the review's show with data read after it landed

  function startRun(run) {
    run.status = 'in_progress'; run.startedAt = t;
    const { event, inputs } = run;
    const own = carry.parseShows(inputs.shows);
    const laneWrite = event === 'workflow_dispatch' && inputs.source === carry.LANE_SOURCE && inputs.redispatched !== 'true' && inputs.write === 'true';
    const carried = useCarry ? carry.carriedShows({ runs: runs.filter((r) => r.conclusion === 'cancelled').map((r) => ({ id: r.id, display_title: r.display_title, conclusion: r.conclusion, created_at: new Date(r.createdAt).toISOString() })), selfRunId: run.id, now: t }) : [];
    const plan = carry.planCarry({ event, source: inputs.source, write: inputs.write === 'true' || event !== 'workflow_dispatch', redispatched: inputs.redispatched, shows: inputs.shows, carried });
    // Before the carry, only a lane write (or the watchdog's redispatch, which is also a lane write) published its show.
    const lanePublishes = laneWrite || (inputs.source === carry.LANE_SOURCE && inputs.write === 'true') ? own : [];
    run.published = [...new Set([...lanePublishes, ...plan.lane, ...plan.carry])];
    run.readAt = t; // the run reads core data when it starts
    at(t + runMs, () => finishRun(run));
  }
  function finishRun(run) {
    run.status = 'completed'; run.conclusion = 'success'; run.finishedAt = t;
    for (const s of run.published) for (const r of landed[s] || []) if (r.at <= run.readAt && publishedAt[r.key] == null) publishedAt[r.key] = t;
    running = null;
    if (pending) { running = pending; pending = null; startRun(running); }
  }
  function dispatch(event, inputs) {
    const run = { id: ++id, event, inputs, createdAt: t, status: 'queued', conclusion: null };
    const laneTitle = event === 'workflow_dispatch' && inputs.source === carry.LANE_SOURCE && inputs.redispatched !== 'true' && inputs.write === 'true' && inputs.shows;
    run.display_title = laneTitle ? `${carry.RUN_TITLE_PREFIX}${inputs.shows}` : 'Publish Show Refresh';
    runs.push(run);
    if (!running) { running = run; startRun(run); return run; }
    if (pending) { pending.status = 'completed'; pending.conclusion = 'cancelled'; pending.cancelledAt = t; }
    pending = run;
    return run;
  }

  const ports = {};
  for (const s of shows) {
    landed[s.showId] = [];
    ports[s.showId] = createStoreRefreshPort({
      show: s.showId, mode: 'on', now: () => t,
      setTimer: (fn, ms) => at(t + ms, fn),
      exec: (cmd, args) => { dispatch('workflow_dispatch', { source: field(args, 'source'), shows: field(args, 'shows'), write: field(args, 'write'), redispatched: field(args, 'redispatched') }); return ''; },
      checkLive: async (urls) => urls.every((u) => publishedAt[u] != null),
    });
    s.times.forEach((when, i) => at(when, async () => {
      const key = `${s.showId}#${i}`;
      landed[s.showId].push({ key, at: t });
      await ports[s.showId].refresh({ expectedUrls: [key] });
    }));
  }
  for (let b = Math.ceil(t / backstopMs) * backstopMs; b < end; b += backstopMs) at(b, () => dispatch('schedule', {}));

  while (queue.length) {
    queue.sort((a, b) => a.at - b.at || a.seq - b.seq);
    const ev = queue.shift();
    if (ev.at > end) break;
    t = Math.max(t, ev.at);
    await ev.fn();
  }

  const cancelledLane = runs.filter((r) => r.conclusion === 'cancelled' && (carry.showsOfTitle(r.display_title) || []).length);
  const lost = cancelledLane.filter((c) => {
    const next = runs.find((r) => r.startedAt != null && r.startedAt >= c.cancelledAt);
    return !next || !(carry.showsOfTitle(c.display_title) || []).every((s) => next.published.includes(s));
  });
  const perShow = shows.map((s) => {
    const lat = landed[s.showId].map((r) => (publishedAt[r.key] == null ? Infinity : publishedAt[r.key] - r.at));
    return { show: s.showId, reviews: lat.length, unpublished: lat.filter((x) => x === Infinity).length, maxLatencyMin: +(Math.max(...lat) / 60000).toFixed(1), stats: ports[s.showId].stats() };
  });
  return {
    useCarry, runMs, runs: runs.length,
    laneWrites: runs.filter((r) => (carry.showsOfTitle(r.display_title) || []).length).length,
    cancelledLaneWrites: cancelledLane.length, lostWrites: lost.length,
    lost: lost.map((r) => ({ id: r.id, title: r.display_title, cancelledAt: new Date(r.cancelledAt).toISOString() })),
    perShow,
  };
}

module.exports = { replayGroup, RUN_MS, BACKSTOP_MS };
