/**
 * BRO-9006: classify owner chat turns that push back on or correct the agent, so session-retro can count
 * repeated corrections ("did you fix this systematically?", "did you test?") as a friction signal.
 * PURE: no fs, no clock. session-retro.js analyze() calls ownerText() then classify() per human turn.
 */
'use strict';

// Order matters: the first matching theme wins, most specific first.
const THEMES = [
  ['systematic-fix', /\b(fix(ed)?|solv(e|ed)|address(ed)?)\b[^.?!\n]{0,40}\bsystematic(ally)?\b|\bsystematic(ally)?\b[^.?!\n]{0,30}\b(fix|root cause)|\b(same|other) (bug|issue|problem)s?\b[^.?!\n]{0,40}\b(elsewhere|cousins?|other places)\b|\broot cause\b[^.?!\n]{0,20}\?|\bwill (this|it) (happen|come back|recur)\b|\bprevent (this|it) from (happening|recurring)\b/i],
  ['did-you-test', /\bdid you (actually )?(test|run|try|verify|check|look at|see)\b|\bhave you (actually )?(tested|run|tried|verified|checked)\b|\bdid (it|that|this) (actually )?work\b|\bnot tested\b|\bnever (tested|ran|ran it|verified)\b/i],
  ['not-done', /\b(still|yet) (not |isn'?t |doesn'?t |broken|failing|wrong|showing|there|happening)|\bnot (fixed|working|deployed|live|done|right|correct)\b|\b(isn'?t|aren'?t|doesn'?t|don'?t|didn'?t|won'?t) (work|fixed|load|show|appear|update|change|deploy|land|merge)\b|\bstill (see|seeing|getting)\b/i],
  ['wrong-approach', /\b(that'?s|this is|you'?re|you are|that is) (wrong|incorrect|not what i (asked|wanted|meant|said))\b|\bnot what i (asked|wanted|meant|said)\b|\bi (never|didn'?t) (asked|say|said|want|ask)\b|\bwhy (did|would) you\b|\bi told you\b|\bi (already )?(said|asked)\b[^.?!\n]{0,30}\b(before|earlier|already)\b|\bagain\?\s*$/i],
  ['stop-undo', /^\s*(no|nope|stop|wait|undo|revert)\b[\s,.!:-]|\b(undo|revert) (that|this|it|those)\b|\bdon'?t (do|touch|change|merge|push|send) (that|this|it)\b/i],
];

/** Owner-typed text from a transcript user event's content, or '' for anything the harness or tools wrote. PURE. */
function ownerText(content) {
  let t;
  if (typeof content === 'string') t = content;
  else if (Array.isArray(content)) {
    if (content.some((b) => b && b.type === 'tool_result')) return '';
    t = content.filter((b) => b && b.type === 'text').map((b) => b.text || '').join('\n');
  } else return '';
  t = t.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').replace(/<pasted_content[\s\S]*?<\/pasted_content[^>]*>/g, '').trim();
  if (!t) return '';
  if (/^\[SYSTEM NOTIFICATION|^<task-notification|^<(command-name|local-command)|^Stop hook feedback|^\[Request interrupted|^This session'?s worker process was restarted|land preflight BLOCK|<webhook-payload|<child-session-event/i.test(t)) return '';
  return t;
}

/** -> theme string, or null when the turn is not a correction. PURE. */
function classify(text) {
  if (typeof text !== 'string') return null;
  const t = text.trim();
  if (!t || t.length > 1500) return null; // a long turn is a brief or a paste, not a correction
  for (const [theme, re] of THEMES) if (re.test(t)) return theme;
  return null;
}

/** Fold classified turns into {count, themes:{theme:n}}. PURE. */
function tally(themes) {
  const out = { count: 0, themes: {} };
  for (const th of themes) { if (!th) continue; out.count++; out.themes[th] = (out.themes[th] || 0) + 1; }
  return out;
}

/** PURE. Rollup over ledger rows -> {measured, total, sessions, themes:{theme:{sessions,turns}}}. Rows before BRO-9006 carry no field. */
function correctionRollup(rows) {
  const out = { measured: 0, total: 0, sessions: 0, themes: {} };
  for (const r of rows) {
    const oc = r && r.ownerCorrections;
    if (!oc || typeof oc.count !== 'number') continue;
    out.measured++;
    out.total += oc.count;
    if (oc.count) out.sessions++;
    for (const [th, n] of Object.entries(oc.themes || {})) {
      const p = out.themes[th] || (out.themes[th] = { sessions: 0, turns: 0 });
      p.sessions++; p.turns += n;
    }
  }
  return out;
}

module.exports = { classify, ownerText, tally, correctionRollup, THEMES };
