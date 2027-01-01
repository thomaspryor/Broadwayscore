#!/usr/bin/env node
/**
 * BRO-10447: read The Times' date index for every Sunday a missing show could
 * have been reviewed, then the theatre-review articles on those Sundays, with
 * the subscriber cookies. Resumable: everything is cached in --cache=DIR.
 * Usage: node scripts/sunday-times-backfill-fetch.js --cache=DIR [--budget-min=N]
 */
'use strict';
const fs = require('fs');
const path = require('path');
const lib = require('./lib/sunday-times-backfill');
const { loadCookiesForDomain } = require('./lib/cookie-loader');

if (require.main === module && process.argv.some((a) => a === '--help' || a === '-h')) {
  console.log('Usage: node scripts/sunday-times-backfill-fetch.js --cache=DIR [--budget-min=N]');
  process.exit(0);
}

const arg = (n, d) => (process.argv.find((a) => a.startsWith(`--${n}=`)) || `=${d}`).split('=').slice(1).join('=');

async function main() {
  const cache = arg('cache', '');
  if (!cache) throw new Error('--cache=DIR is required');
  fs.mkdirSync(cache, { recursive: true });
  const deadline = Date.now() + Number(arg('budget-min', '60')) * 60000;
  const root = path.join(__dirname, '..', 'data');
  const load = (f, k) => { const j = JSON.parse(fs.readFileSync(path.join(root, f), 'utf8')); return j[k] || j; };
  const missing = lib.missingShows(load('shows.json', 'shows'), load('reviews.json', 'reviews'));
  const titlesBySunday = new Map();
  for (const s of missing) for (const d of lib.sundaysFor(s.openingDate)) {
    if (!titlesBySunday.has(d)) titlesBySunday.set(d, []);
    titlesBySunday.get(d).push(s.title);
  }
  const sundays = [...titlesBySunday.keys()].sort().reverse();
  const read = (f) => { try { return JSON.parse(fs.readFileSync(path.join(cache, f), 'utf8')); } catch { return {}; } };
  const index = read('sundays.json');
  const articles = read('articles.json');
  const save = () => {
    fs.writeFileSync(path.join(cache, 'sundays.json'), JSON.stringify(index));
    fs.writeFileSync(path.join(cache, 'articles.json'), JSON.stringify(articles));
  };

  const cookies = loadCookiesForDomain('thetimes.co.uk');
  if (!cookies) throw new Error('no Times cookies');
  const { chromium } = require('playwright');
  const browser = await chromium.launch({ headless: false, channel: 'chrome', args: ['--disable-blink-features=AutomationControlled'] });
  const context = await browser.newContext();
  await context.addCookies(cookies.map((c) => ({ name: c.name, value: c.value, domain: c.domain, path: c.path || '/', secure: !!c.secure, httpOnly: !!c.httpOnly, sameSite: 'Lax' })));
  const page = await context.newPage();
  const pause = (ms) => page.waitForTimeout(ms + Math.random() * ms);

  console.log(`${missing.length} shows, ${sundays.length} Sundays`);
  for (const d of sundays) {
    if (index[d] || Date.now() > deadline) continue;
    try {
      const res = await page.goto(`https://www.thetimes.com/html-sitemap/${d}`, { waitUntil: 'domcontentloaded', timeout: 45000 });
      await page.waitForSelector('a[href*="/article/"]', { state: 'attached', timeout: 20000 }).catch(() => {});
      const links = await page.$$eval('a[href*="/article/"]', (a) => a.map((x) => ({ headline: x.innerText.trim(), url: x.href })));
      // An empty page is a failed read, not an empty Sunday: leave it unread.
      if (res && res.status() === 200 && links.length >= 20) index[d] = links.filter((l) => /theatre|review/i.test(`${l.headline} ${l.url}`));
      else console.log(`  unread ${d}: status ${res && res.status()}, ${links.length} links`);
    } catch (e) { console.log(`  unread ${d}: ${e.message.split('\n')[0]}`); }
    if (Object.keys(index).length % 25 === 0) { save(); console.log(`  sundays ${Object.keys(index).length}/${sundays.length}`); }
    await pause(700);
  }
  save();

  const { ADAPTERS } = require('./lib/browser-outlet-adapters');
  const todo = [];
  for (const d of sundays) for (const l of index[d] || []) {
    if (lib.isCandidateLink(l, titlesBySunday.get(d))) todo.push({ ...l, date: d });
  }
  console.log(`${todo.length} candidate articles`);
  let n = 0;
  let short = 0;
  for (const c of todo) {
    if (articles[c.url]) continue;
    if (Date.now() > deadline) break;
    try {
      const r = await ADAPTERS.thetimes.extract(page, c.url);
      if (r.error || !r.text || r.len < 500) {
        console.log(`  no text: ${r.error || r.len} ${c.url}`);
        // Several short reads in a row means the login dropped, not short articles.
        if (++short >= 8) { console.log('STOP: 8 unreadable articles in a row'); break; }
      } else {
        short = 0;
        const byline = await page.$$eval('script[type="application/ld+json"]', (els) => {
          for (const el of els) {
            try { const j = JSON.parse(el.textContent); if (j.author) return [].concat(j.author).map((a) => a.name).filter(Boolean).join(', '); } catch { /* next */ }
          }
          return '';
        });
        articles[c.url] = { headline: c.headline, date: c.date, byline, text: r.text };
      }
    } catch (e) { console.log(`  fail: ${e.message.split('\n')[0]} ${c.url}`); }
    if (++n % 15 === 0) { save(); console.log(`  articles ${n}/${todo.length}`); }
    await pause(1800);
  }
  save();
  console.log(`DONE sundays=${Object.keys(index).length}/${sundays.length} articles=${Object.keys(articles).length}/${todo.length}`);
  await browser.close();
}

if (require.main === module) main().catch((e) => { console.error(e); process.exit(1); });
