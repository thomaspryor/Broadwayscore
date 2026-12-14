'use strict';
// BRO-8688: recent commits for the growth brief's cause lines.
// Local git first; the GitHub commits API when the checkout is shallow or git has nothing.
const { execFileSync } = require('child_process');
const G = require('./growth-brief');

const BOT_AUTHOR = /\[bot\]|github-actions/i;
// Same paths on both branches, so the evidence set does not depend on the source.
const PATHS = ['src', 'public', 'scripts', 'next.config.js', 'data/shows.json'];
// 20 pages x 100 = 2000 commits per path. The first live run (BRO-8712) hit the old 5-page cap:
// `scripts` had 962 commits in one week and the brief saw 517 of 975 overall.
const MAX_PAGES = 20;
const API_BUDGET_MS = 4 * 60 * 1000;

// Local history is trusted only if it reaches back past the window start: a depth-1 or
// partly fetched checkout can hold a few in-window commits and still miss the rest.
function historyCoversWindow(win) {
  try { return execFileSync('git', ['log', '-1', `--before=${win.start}T00:00:00Z`, '--format=%H'], { encoding: 'utf8' }).trim().length > 0; } catch { return false; }
}

function recentCommitsFromGit(win) {
  try {
    const out = execFileSync('git', ['log', `--since=${win.start}T00:00:00Z`, `--until=${G.addDays(win.end, 1)}T00:00:00Z`, '--format=%as|%an|%s', '--', ...PATHS], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
    return out.split('\n').filter(Boolean).map((l) => { const [date, author, ...s] = l.split('|'); return { date, author, subject: s.join('|') }; }).filter((c) => !BOT_AUTHOR.test(c.author));
  } catch (e) { console.warn(`growth-brief: git log failed (${e.message.split('\n')[0]})`); return []; }
}

// One paginated, path-filtered query per path, de-duplicated by sha.
async function recentCommitsFromApi(win) {
  const token = process.env.GITHUB_TOKEN, repo = process.env.GITHUB_REPOSITORY;
  if (!token || !repo) { console.warn('growth-brief: GitHub API fallback skipped (no GITHUB_TOKEN or GITHUB_REPOSITORY)'); return []; }
  const seen = new Map();
  // One path failing (timeout, bad JSON) must not drop the other paths, and the whole fetch
  // stays well inside the job's 30-minute budget however slow the API is.
  const deadline = Date.now() + API_BUDGET_MS;
  for (const p of PATHS) {
    try {
      for (let page = 1; page <= MAX_PAGES; page++) {
        if (Date.now() > deadline) { console.warn(`growth-brief: GitHub commits API budget spent at ${p} page ${page}; later commits are missing`); return finish(seen); }
        const url = `https://api.github.com/repos/${repo}/commits?since=${win.start}T00:00:00Z&until=${G.addDays(win.end, 1)}T00:00:00Z&path=${encodeURIComponent(p)}&per_page=100&page=${page}`;
        const res = await fetch(url, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(30000) });
        if (!res.ok) { console.warn(`growth-brief: GitHub commits API returned ${res.status} for ${p}`); break; }
        const rows = await res.json();
        for (const c of rows) seen.set(c.sha || `${p}:${page}:${seen.size}`, c);
        if (rows.length < 100) break;
        if (page === MAX_PAGES) console.warn(`growth-brief: GitHub commits API hit the ${MAX_PAGES}-page cap for ${p}; older commits in the window are missing`);
      }
    } catch (e) { console.warn(`growth-brief: GitHub commits API failed for ${p} (${e.message})`); }
  }
  return finish(seen);
}

function finish(seen) {
  return [...seen.values()]
    .map((c) => { const a = (c.commit && c.commit.author) || {}; return { date: String(a.date || '').slice(0, 10), author: a.name || '', subject: String((c.commit && c.commit.message) || '').split('\n')[0], bot: Boolean(c.author && c.author.type === 'Bot') }; })
    .filter((c) => c.date && !c.bot && !BOT_AUTHOR.test(c.author))
    .map(({ date, author, subject }) => ({ date, author, subject }));
}

async function recentCommits(win) {
  if (historyCoversWindow(win)) {
    const local = recentCommitsFromGit(win);
    if (local.length) { console.log(`growth-brief: commits from local git (${local.length})`); return local; }
  }
  const api = await recentCommitsFromApi(win);
  console.log(`growth-brief: commits from the GitHub API (${api.length})`);
  return api;
}

module.exports = { recentCommits, recentCommitsFromGit, recentCommitsFromApi, historyCoversWindow };
