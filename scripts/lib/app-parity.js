'use strict';
/**
 * app-parity.js (BRO-9475): which website commits change a screen the iPhone app copies by hand.
 *
 * Why: the Dec 15 show-page score panels and A+ shimmer (BRO-9401) shipped on the website only.
 * The grade colours reached the app because that thread listed them; nothing prompted the rest,
 * and Tom found the gap himself on Dec 16. scripts/app-parity-watch.js runs this daily and files
 * one dispatch card per piece of work, so a web change to these files always leaves an app task.
 * A commit counts as handled once its 10-char sha is written on any card carrying an
 * APP-PARITY-WEB marker (open or closed), so a missed or capped day retries for the whole window.
 *
 * A commit opts out with a body line `APP-PARITY: <app commit sha | n/a reason>` (it was ported
 * in the same session, or it changes nothing the app shows).
 */

/** Web files whose look or wording the app mirrors (app files cite them in comments). */
const MIRRORED_PATHS = [
  'src/components/show-page/ShowHeroRedesign.tsx',
  'src/components/show-page/TakeLists.tsx',
  'src/components/show-page/ShowPageBelowFold.tsx',
  'src/components/show-cards/ScoreBadge.tsx',
  'src/components/show-cards/ScoreBreakdownBar.tsx',
  'src/components/show-cards/AudienceGradeTile.tsx',
  'src/components/show-cards/ShowListCard.tsx',
  'src/components/show-cards/MiniShowCard.tsx',
  'src/components/ShowImage.tsx', // missing-poster placeholder ("Image coming soon", BRO-9175)
  'src/lib/audience-grade-utils.ts',
  'src/config/score-buckets.ts', // ScoreBadge thresholds
  'scripts/lib/score-tiers.js', // ScoreBadge tier cut-offs
];

/**
 * The watch looks no further back than its launch: older web work (listed on BRO-9475) is checked
 * by hand once instead of flooding the dispatch queue with ten cards on the first run.
 */
const WATCH_START = '2026-12-16T00:00:00Z';

const { isTerminalStateType } = require('./linear-state-types.js');

const OPT_OUT_RE = /^APP-PARITY:\s*\S/m;
/** Bot and data commits never change app-mirrored UI on purpose. */
const SKIP_SUBJECT_RE = /\[skip ci\]|^data:|^audit:|^checkpoint:|^Merge /i;

function mirroredFilesIn(files) {
  return (files || []).filter((f) => MIRRORED_PATHS.includes(f));
}

/**
 * commits: [{ sha, subject, body, files: [path] }] -> the ones that need an app port, with the
 * mirrored files each touched. Pure; no git or network.
 */
function commitsNeedingAppPort(commits) {
  const out = [];
  for (const c of commits || []) {
    if (!c || !c.sha) continue;
    if (SKIP_SUBJECT_RE.test(c.subject || '')) continue;
    if (OPT_OUT_RE.test(c.body || '')) continue;
    const files = mirroredFilesIn(c.files);
    if (files.length) out.push({ ...c, files });
  }
  return out;
}

const CARD_ID_RE = /\bBRO-\d+\b/;

/**
 * One port task per card: commits that share their first BRO-N are one piece of work (BRO-9401 was
 * four commits). A commit with no card id stands alone. Returns [{ key, commits, files }], oldest first.
 */
function groupForCards(commits) {
  const groups = new Map();
  for (const c of [...(commits || [])].reverse()) {
    // The subject's card id wins: a body often cites older cards ("regression from BRO-9401").
    const m = String(c.subject || '').match(CARD_ID_RE) || String(c.body || '').match(CARD_ID_RE);
    const key = m ? m[0] : String(c.sha).slice(0, 10);
    if (!groups.has(key)) groups.set(key, { key, commits: [], files: [] });
    const g = groups.get(key);
    g.commits.push(c);
    for (const f of c.files) if (!g.files.includes(f)) g.files.push(f);
  }
  return [...groups.values()];
}

/**
 * Stable marker the watch searches open cards for, so a piece of work files at most one card.
 * The hyphen is dropped (BRO9401) because Linear rewrites a bare "BRO-9401" into an issue link,
 * and the search would then never find it.
 */
function parityMarker(key) {
  return `APP-PARITY-WEB ${markerKey(key)}`;
}

function markerKey(key) {
  return String(key).replace(/^BRO-/, 'BRO');
}

/** True when a card description carries this key's marker (exact: BRO947 never matches BRO9475). */
function describesKey(description, key) {
  const k = markerKey(key).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`APP-PARITY-WEB ${k}(?![0-9A-Za-z])`).test(String(description || ''));
}

const shortSha = (sha) => String(sha).slice(0, 10);

/**
 * groups (groupForCards) + issues [{ identifier, description, state: { type } }] carrying markers
 * -> [{ kind: 'skip'|'append'|'file', group, commits, issue? }]. A commit is handled when its short
 * sha is on any marker card. New commits go onto an OPEN card for the same key, else a new card.
 */
function planActions(groups, issues) {
  const all = (issues || []).map((i) => String(i.description || '')).join('\n');
  return (groups || []).map((g) => {
    const commits = g.commits.filter((c) => !all.includes(shortSha(c.sha)));
    if (!commits.length) return { kind: 'skip', group: g, commits };
    const open = (issues || []).find((i) => describesKey(i.description, g.key)
      && !isTerminalStateType(i.state && i.state.type));
    const files = [...new Set(commits.flatMap((c) => c.files))];
    const group = { ...g, commits, files };
    return open ? { kind: 'append', group, commits, issue: open } : { kind: 'file', group, commits };
  });
}

function appendNotes(g) {
  return ['', `Later website commits (${parityMarker(g.key)}):`, ...g.commits.map((c) => `- ${shortSha(c.sha)} ${c.subject}`), `Files: ${g.files.join(', ')}.`].join('\n');
}

function cardTitle(g) {
  const last = g.commits[g.commits.length - 1];
  const subject = String(last.subject || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  return `App parity (${g.key}): bring "${subject}" to the iPhone app`;
}

function cardNotes(g) {
  return [
    `The website changed a screen the iPhone app copies by hand (${parityMarker(g.key)}).`,
    '',
    'Website commits:',
    ...g.commits.map((c) => `- ${shortSha(c.sha)} ${c.subject}`),
    '',
    `Website files: ${g.files.join(', ')}.`,
    '',
    'Port the same visible change to thomaspryor/BroadwayScorecard-app (show page: app/show/[slug].tsx and components/show-page/; badges: components/show-cards/), show a phone-width side-by-side of app vs live website, then ship once per round. If the change shows nothing in the app, close this card with the reason.',
    '',
    `APP-PARITY-FILING: ${shortSha(g.commits[0].sha)}`,
    '## Acceptance criteria',
    'After shipping, add an APP-PARITY-RESOLUTION: ported: comment describing the phone-width comparison (at least 30 characters), plus PR-EVIDENCE: merged deployed checked with the BroadwayScorecard-app commit URL; the landed commit must name this card. If no port is needed, add an APP-PARITY-RESOLUTION: noise: comment explaining what you compared and why the app is unaffected (at least 30 characters). Description instructions do not count as resolution evidence.',
    `VERIFY: node scripts/lib/app-parity-resolution.js --key=${shortSha(g.commits[0].sha)}`,
    '',
    'Why this card exists: BRO-9475 (the Dec 15 score panels reached the website but not the app).',
  ].join('\n');
}

module.exports = { MIRRORED_PATHS, WATCH_START, commitsNeedingAppPort, mirroredFilesIn, groupForCards, parityMarker, describesKey, planActions, appendNotes, cardTitle, cardNotes };
