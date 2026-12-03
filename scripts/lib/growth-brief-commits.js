'use strict';
// BRO-8688: recent commits for the growth brief's cause lines (git first, GitHub API fallback).
const { execFileSync } = require('child_process');
const G = require('./growth-brief');

const BOT_AUTHOR = /\[bot\]|github-actions/i;

function recentCommitsFromGit(win) {
  try {
    const out = execFileSync('git', ['log', `--since=${win.start}T00:00:00Z`, `--until=${G.addDays(win.end, 1)}T00:00:00Z`, '--format=%as|%an|%s', '--', 'src', 'public', 'scripts', 'next.config.js', 'data/shows.json'], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
    return out.split('\n').filter(Boolean).map((l) => { const [date, author, ...s] = l.split('|'); return { date, author, subject: s.join('|') }; }).filter((c) => !BOT_AUTHOR.test(c.author));
  } catch { return []; }
}

// The runner checkout is depth 1 and a shallow fetch of history times out, so
// when git has nothing the commit list comes from the GitHub API (no pack
// transfer). Needs GITHUB_TOKEN and GITHUB_REPOSITORY; any failure returns [].
async function recentCommitsFromApi(win) {
  const token = process.env.GITHUB_TOKEN, repo = process.env.GITHUB_REPOSITORY;
  if (!token || !repo) return [];
  try {
    const url = `https://api.github.com/repos/${repo}/commits?since=${win.start}T00:00:00Z&until=${G.addDays(win.end, 1)}T00:00:00Z&per_page=100`;
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(30000) });
    if (!res.ok) return [];
    return (await res.json()).map((c) => ({ date: String((c.commit.author || {}).date || '').slice(0, 10), author: (c.commit.author || {}).name || '', subject: String(c.commit.message || '').split('\n')[0] })).filter((c) => c.date && !BOT_AUTHOR.test(c.author));
  } catch { return []; }
}

async function recentCommits(win) {
  const local = recentCommitsFromGit(win);
  return local.length ? local : recentCommitsFromApi(win);
}

module.exports = { recentCommits, recentCommitsFromGit, recentCommitsFromApi };
