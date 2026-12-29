#!/usr/bin/env node
// scripts/lib/transcript-scan.mjs — read a Claude Code session transcript
// (JSONL) and answer narrow questions about it. Used by hooks to enforce
// the visual-qa gate without duplicating transcript-parsing logic in shell.
//
// CLI:
//   --transcript=<path>           required, path to the .jsonl transcript
//   --query=<mode>                required, one of:
//     ui-edits-without-verdict     return most-recent Edit/Write to a UI file (path, ts, mtime), or null
//     approval-of <hash>           true iff last user TEXT message contains "APPROVED: <hash>" exactly
//     push-ingress --command=<c>   true iff <c> matches a push-ingress pattern (git push, gh pr merge,
//                                  scripts/.*push.*, etc.) — does not actually read transcript
//     reference-attached           true iff any user message in transcript has an image attachment
//     visual-claim-language        true iff last assistant TEXT block contains banned visual-correctness
//                                  claim AND no "NO-VERIFY:" in same block
//     bypass-token --token=<T>     true iff in-flight assistant turn has a line "<T>: <reason ≥15 chars>"
//     override-active-for-push     true iff last user msg contains "ship immediately for: <reason>"
//                                  AND no consume marker exists for current session
//                                  (caller writes marker via --consume after using)
//                                  BRO-7851 advisory: logs would-block-override-not-owner-turn when the
//                                  override is from a superseded turn or echoes the agent's own text
//
// Exit: 0 + JSON to stdout on success; 1 bad args; 2 transcript not found.

import { readFileSync, existsSync, realpathSync, writeFileSync, appendFileSync, mkdirSync, statSync, openSync, writeSync, closeSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir, homedir } from 'node:os';
import { isMainModule } from './is-main-module.mjs';
import { classifyOwnerReply, classifyOwnerReplyTier, isAskOnlyComplaint, isAckOnly, isStatusQuestionOnly } from './owner-reply-classifier.mjs';
import { shownVisuals } from './thread-visual-show-gate.mjs';

// This file lives at <root>/scripts/lib/, so the checkout root is two levels
// up. Derived from THIS file rather than cwd on purpose: the gate hooks invoke
// it from whatever directory the agent happens to be in, including a worktree,
// and the allowlist's symlink-escape check must resolve against the same tree
// the command names.
const CANONICAL_REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

// ── shared regex / config ────────────────────────────────────────────────────

const UI_PATH_PATTERNS = [
  /\/src\/.*\.(tsx|jsx|css|scss|module\.css)$/,
  /\/tailwind\.config\.(js|ts|cjs|mjs)$/,
  /\/postcss\.config\.(js|ts|cjs|mjs)$/,
];

// Push-ingress: every entrypoint that can land changes on origin/main.
// Maintained via /ship-check findings — every gap added here as it's found.
//
// Bypasses caught in /ship-check round 1:
//  - direct exec: `./scripts/lib/push-with-retry.sh`
//  - other shells: `zsh scripts/...push...`
//  - `gh workflow run vercel-deploy.yml` (lowercase + .yml suffix)
// Bypasses caught in /ship-check round 2 (Claude reviewer P0-2):
//  - absolute path: `/usr/bin/git push` → match git regardless of leading path
//  - node wrapper scripts: `node scripts/push-foo.js`
//  - python/ruby/etc. wrappers
// Bypass caught in /ship-check round 3 (2026-07-12, review-gate P0-2):
//  - `git -C <path> push` / `git --git-dir=… push` / `git -c k=v push` — agent
//    sessions use -C habitually because cwd resets between Bash calls.
const GIT_GLOBAL_OPTS = String.raw`(?:-C\s+[^\s;&|]+\s+|-c\s+[^\s;&|]+\s+|--git-dir=[^\s;&|]+\s+|--work-tree=[^\s;&|]+\s+|--no-pager\s+)*`;
// BRO-3046: the script alternatives below match any path under scripts/ whose
// filename merely CONTAINS "push", which swept in read-only callers that can
// never reach a remote — `node scripts/audit-push-retry-budgets.js` (a CI
// advisory audit) was hard-blocked by pre-push-review-gate.sh with "push to
// main of 1335 unreviewed code lines" while attempting no push at all. 39
// files under scripts/ classified isPush; 17 of them are test harnesses.
//
// The exclusion is applied by SUBTRACTING these tokens from the command before
// matching, NOT as a negative lookahead inside PUSH_INGRESS_RE. A lookahead
// would silently un-gate a compound command — `node scripts/audit-push-foo.js
// && git push origin main` must still gate, and it does, because only the
// audit token is scrubbed and the `git push` remains.
//
// A NAME IS NOT A SAFETY PROPERTY. This regex only finds CANDIDATE tokens; a
// candidate is scrubbed solely when it appears in READONLY_SCRIPT_ALLOWLIST
// below. See that constant's header for why nothing is inferred from a file's
// name or its contents.
//
// Deliberately NOT attempted here: basename-anchoring the "push" match. Review
// measured that 16 of ~19 scripts that really can push to origin have no
// "push" in their basename at all (merge-worktree-to-main.sh,
// sync-review-texts.sh, autonomous-merge.js, …). They are ungated today too
// (review-gate.mjs:841 documents that for merge-worktree-to-main.sh); anchoring
// would not add coverage, it would only encode a false claim of it. A real
// "mutates the remote" registry is the follow-up, filed separately.
// Every run is bounded to [^\s;&|)>] — NOT \S. Adversarial review found that
// `\S` includes `&`, `|`, `;` and `>`, so an UNSPACED compound command had its
// real push swallowed by the scrub and sailed through the gate:
//   node scripts/audit-a.js&&git push     -> was scrubbed to nothing, isPush:false
//   node scripts/audit-a.js;git push      -> same
//   node scripts/audit-x.js&&gh pr merge 1 -> same
// The spaced form gated correctly, which is exactly why the first version of
// this test suite (which only covered the spaced form) proved nothing about the
// class. The trailing lookahead already assumed this alphabet; the runs now
// agree with it.
const READONLY_SCRIPT_TOKEN_RE = /(?:^|(?<=[\s;&|(]))[^\s;&|)>]*scripts\/(?:[^\s;&|)>]*\/)?(?:(?:audit|check)-[^\s;&|)>]*|[^\s;&|)>]*\.(?:test|race-test)\.[a-z0-9]+)(?=$|[\s;&|)>])/gi;
// `(?:[^\s]*\/)?` on each script alternative (not just the git one) closes a
// pre-existing FALSE NEGATIVE found by the same review: an absolute path
// escaped every script arm, so `node /Users/…/scripts/lib/push-with-retry.js`
// returned isPush:false and pushed past the gate entirely.
// `(?:-{1,2}[^\s]+\s+)*` after the interpreter closes a second pre-existing
// false negative alongside the absolute-path one: no flags were allowed between
// the runner and the path, so `node --test scripts/lib/push-foo.test.mjs`
// matched nothing and was never gated at all — which is precisely the shape of
// a test file that really pushes.
const PUSH_INGRESS_RE = new RegExp(String.raw`(^|[\s;&|(])(?:[^\s]*\/)?(?:git\s+${GIT_GLOBAL_OPTS}push|gh\s+pr\s+merge|gh\s+pr\s+create\s+[^\n]*--auto|(?:bash|sh|zsh|env|python3?|ruby|node)\s+(?:-{1,2}[^\s]+\s+)*\S*scripts\/\S*push\S*|\.?\/\S*scripts\/\S*push\S*|gh\s+workflow\s+run\s+["']?(?:[^\s"']*deploy|[Dd]eploy)|(?:npm|pnpm|yarn)\s+(?:run\s+)?(?:deploy|push|publish))`, 'i');

// Visual-claim-language: phrases the agent uses when claiming UI work is done
// without actually proving it. Each was observed in real failure transcripts.
//
// /ship-check round 2 (Claude P1-1) found these matched legit non-UI prose
// ("the function renders correctly", "looks correct after refactor"). To
// avoid false positives, the caller (queryVisualClaimLanguage) requires a
// UI-context noun within ±80 chars of the matched phrase OR the phrase to
// be the LAST sentence of the assistant message.
const VISUAL_CLAIM_RE = /\b(live on production|looks correct|matches the design|ready to ship|visually verified|looks good on (mobile|desktop|tablet)|shipped successfully|works as designed|renders correctly)\b/i;
const UI_CONTEXT_RE = /\b(design|button|card|page|layout|component|UI|screen|viewport|mobile|tablet|desktop|pixel|css|tailwind|tsx|jsx|column|row|grid|flex|glow|pill|badge|font|color|width|height|padding|margin|overflow|click|tap|hover|render|view|modal|dropdown|nav|header|footer)\b/i;

// Override phrase mechanic — user-issued one-shot bypass scoped to next push.
//
// /ship-check round 2 (Claude P0-3) found this matched negated/quoted prose
// ("do NOT ship immediately for: any reason"). To prevent that, require the
// phrase to start at a line boundary (line head, after newline, or after
// list-marker punctuation), and reject if preceded by a negation in the
// preceding ~30 chars of the same line.
const OVERRIDE_RE = /(^|\n)\s*(?:[-*>]\s*)?ship immediately for:\s*\S+/i;
const NEGATION_RE = /\b(?:not?|never|don'?t|do\s+not|avoid|please\s+do(?:n'|\s+no)t)\b[^\n]{0,30}$/i;

// "APPROVED:" detection — must be followed by a hash. Strict, case-sensitive.
function approvalRe(hash) {
  // 16-char hex; escape characters in user-provided hash.
  // diacritic-guard-ok: hash is our own hex verdict hash, not a title
  const safe = String(hash).replace(/[^a-zA-Z0-9]/g, '');
  if (!safe) return null;
  // Match `APPROVED: <hash>` allowing optional trailing chars but anchor on hash boundary.
  return new RegExp(`APPROVED:\\s+${safe}\\b`);
}

// Plain-language approval (2026-05-29): transcribing the exact `APPROVED: <hash>`
// was painful, pointless friction — for a non-technical user a 16-char hash is
// noise. When a UI push is gated AND a fresh verdict already exists, a clear
// plain affirmative in the last user message is enough; the human glance (they
// confirm after seeing the visual) is the real safety, the hash never was.
// Negation-guarded so it stays a deliberate yes (fails toward asking again, not
// toward shipping, on anything ambiguous).
// Word lists and clause rules live in owner-reply-classifier.mjs (BRO-7848): a negation word
// now only blocks the clause it sits in, and a bare "go" counts. Still fails toward asking.
// BRO-7873: the shape checks that run before ANY reading of the reply, rules or judge alike:
// the explicit-hash form is per-hash scoped, and a question is never a yes.
function rejectedByShape(text) {
  if (!text || typeof text !== 'string') return true;
  // If the user used the explicit hash form (`APPROVED: <hash>`), honor it
  // STRICTLY via approvalRe — the bare word "approved" must not approve a
  // DIFFERENT verdict than the one named. Preserves per-hash scoping so a stale
  // approval of verdict A can't green-light verdict B.
  if (/APPROVED:\s*[A-Za-z0-9]{6,}/.test(text)) return true;
  // BRO-7295: a question ("did you push it?", "should we deploy?") is not a
  // yes. Only a literal yes/approved inside it counts, which keeps the
  // frustrated "HOW MANY TIMES DO I HAVE TO SAY YES?!" working.
  // A question about approval is not approval: "did my yes get recorded?", "is it approved?".
  if (/^\s*(?:did|is|was|does|do|has|have|can|will|should|are|what|why|when|where|which)\b[^]*\?\s*$/i.test(text)) return true;
  if (/\?\s*$/.test(text.trim()) && !/\b(?:yes|yep|yup|yeah|approved?)\b/i.test(text)) return true;
  // A rhetorical question with no question mark ("Why should I approve a layout this cramped") is not a yes either.
  if (/^\s*(?:why|how come|should i|would i)\b/i.test(text) && !/\b(?:yes|yep|yup|yeah)\b/i.test(text)) return true;
  return false;
}

// Talking about being asked to approve ("I keep getting asked to approve screenshots that are stale") is not approving,
// unless the rest of the message is a yes on its own ("approved, I asked you to approve it, ship it").
const ASKED_TO_APPROVE_RE = /\bask(?:s|ed|ing)?\b[^.?!\n]{0,80}?\bto\s+approv\w*/gi;
function isPlainApproval(text) {
  if (rejectedByShape(text)) return false;
  if (typeof text === 'string' && text.search(ASKED_TO_APPROVE_RE) !== -1) {
    const rest = text.replace(ASKED_TO_APPROVE_RE, ' ');
    if (!(classifyOwnerReply(rest) === 'approve' && classifyOwnerReplyTier(rest) === 'hard-approve')) return false;
  }
  // "don't ship", "not yet", "yes but wait" etc. stay stops. BRO-7873: a weak yes plus other content ("nice. one thing, ...") is
  // gray, not a rules approval, so the judge (or the owner) reads the rest.
  return classifyOwnerReply(text) === 'approve' && classifyOwnerReplyTier(text) === 'hard-approve';
}

// BRO-7295: who wrote this record? Only the owner's own typed text may approve.
// Compaction summaries, hook feedback, task notifications, peer/subagent
// messages and wake events are written by the harness or other agents and must
// never be read as the owner's reply (nor be skipped over as a "last message").
// Fails toward synthetic: an unknown origin kind is NOT the owner.
const HUMAN_ORIGIN_KINDS = new Set(['user', 'human']);
const SYNTHETIC_TEXT_RE = /^\s*(?:This session is being continued from a previous conversation|<system-reminder>|<command-name>|<local-command-|<task-notification>|<wake\b|<agent-message\b|<cross-session-message\b|\[SYSTEM NOTIFICATION|Stop hook feedback:|<user-prompt-submit-hook>|Caveat: The messages below|\[Request interrupted)/i;
export function isSyntheticRecord(r, text) {
  if (r && (r.isCompactSummary || r.isMeta || r.isSynthetic || r.isSidechain || r.isVisibleInTranscriptOnly || r.turnCompanion)) return true;
  const origin = r && (r.origin || r.attachment?.origin);
  if (origin && !HUMAN_ORIGIN_KINDS.has(origin.kind)) return true;
  return SYNTHETIC_TEXT_RE.test(text || '');
}

/**
 * BRO-9330: the owner's own words inside a project-thread wake, or null.
 * In a Claude project thread (CLAUDE_CODE_ENTRYPOINT=remote_projects) every owner message reaches the session as a
 * `<wake>` user record, which SYNTHETIC_TEXT_RE marks synthetic, so no query could see the owner's yes there (the
 * BRO-9315 email settings approval was re-asked by email after "Looks great" in the thread). Trust comes from fields
 * the harness writes on the record (origin.kind "human" and projectsUserTurn), never from the text: a wake quoted
 * in a tool result, a Linear comment or another Claude's relay carries neither. Inside it, only the message element
 * that triggered the wake, written by a human with principal trust, counts. Anything else fails closed (null).
 * Kill switch: THREAD_OWNER_TEXT_DISABLED=1.
 */
const WAKE_MESSAGE_RE = /<message\b([^>]*)>([\s\S]*?)<\/message>/g;
// Whole attribute names only (x-from= is not from=); a repeated attribute is ambiguous, so it fails closed.
function attrOf(attrs, name) {
  const all = [...attrs.matchAll(new RegExp(`(?:^|\\s)${name}="([^"]*)"`, 'g'))];
  return all.length === 1 ? all[0][1] : null;
}
// A tapped option counts as its label only when the card asked about the look of a change or putting it live; any other
// card keeps the whole sentence (question included), which no rule reads as a plain yes, so a tap meant for something
// else cannot clear the visual gate.
// BRO-9402: "Put the moved critics loved/gripes block live?" missed the old "put (it )?live" wording, so the owner's tap
// read as unclear and he was asked twice. Shipping a named visual item also counts; unrelated cards remain excluded.
const VISUAL_CARD_QUESTION_RE = /\b(?:look(?:s)? (?:right|good|ok(?:ay)?)|screenshots?|designs?|layouts?|pages?|go live|ship (?:it|this)|put (?:it|this|them|these) live|work(?:s)? well on mobile)\b/i;
// "Put X live?" / "Ship X?" count only when X names something on screen.
const GO_LIVE_RE = /\b(?:(?:put|ship|take|make)\b[^?.!]{0,60}?\blive|goes live|ship\b)/i;
const VISUAL_NOUN_RE = /\b(?:blocks?|sections?|cards?|pages?|layouts?|designs?|screens?|footers?|headers?|banners?|buttons?|badges?|tweaks?|fix(?:es)?|mobile|redesign|look|styles?|colou?rs?|fonts?|icons?|posters?|hero|menus?|tabs?|lists?|moves?|moved|scorecard|wording|text|answers?|copy)\b/i;
// A card about something other than how a change looks keeps its question even if it says "put ... live".
const NON_VISUAL_CARD_RE = /\b(?:migrations?|backfill|scripts?|cron|workflows?|broadcasts?|secrets?|database|spend|budget|pric(?:e|es|ing)|payments?|stripe|delete|data fix)\b|\$\d/i;
const CARD_PICK_RE = /^Chose "([^"]+)" on the decision card asking "([\s\S]*)"\s*$/;

// BRO-10096: a visual topic alone says nothing about which action a yes would authorize.
// These are complete, affirmative card forms, not keywords to look for in a longer question.
// Detect the envelope even inside a batch. Only an entire single card can shed it.
const CARD_CONTEXT_RE = /" on the decision card asking "/i;
const SHIP_LABEL = /^(?:yes,? )?(?:ship (?:it|this|them|these|both)|(?:make|put) (?:it|this|them|these|both) live|go live)[.!]?$/i;
const UI_TERM = /^(?:blocks?|sections?|cards?|pages?|layouts?|designs?|screens?(?:hots?)?|footers?|headers?|banners?|buttons?|badges?|tweaks?|fix(?:es)?|mobile|redesign|styles?|colou?rs?|fonts?|icons?|posters?|hero|pop-ups?|menus?|tabs?|moves?|wording|text|answers?|copy)$/i;
const UI_MODIFIER = /^(?:the|this|these|both|two|new|updated|revised|moved|built|real|settings|home|landing|login|(?:dark|light)-mode|show|tour|UK|tile|critics?|loved\/gripes|audience)$/i;
const PRONOUN = /^(?:it|this|these|them)$/i;
function displaySubject(name) {
  if (PRONOUN.test(name)) return true;
  // An email settings page is on screen. Sending a list or an email is a separate decision.
  const words = name.replace(/\bemail (?=settings pages?$)/i, '').split(' ');
  return words.length <= 10 && UI_TERM.test(words.pop()) && words.every(w => UI_MODIFIER.test(w) || UI_TERM.test(w));
}

// BRO-10228: "Put the "My 2026" picture live on the website and app?" / "Yes, both" was refused. Naming WHERE it goes
// live adds nothing to what the yes covers, as long as the website is one of the places; the subject must still be
// something on screen. An app-only card never matches, so it cannot release a website change.
const PLACE_RE = / live on (?:(?:the |our )?(?:website|site)( and (?:the |our )?(?:(?:iPhone|iOS) )?app)?|(?:the |our )?(?:(?:iPhone|iOS) )?(app) and (?:the |our )?(?:website|site))( now)?\?$/i;
const TITLED_SUBJECT_RE = /^(?:the |this )?(?:new |updated |revised )?«title» (?:pages?|screens?|pictures?|layouts?|designs?|sections?|cards?|tabs?|buttons?|banners?|menus?)$/i;
const HOLDING_TITLE_RE = /\b(?:hold|wait|not|don['’]?t|never|until|unless|after|later|draft|cancel|remove)\b/i;
const HOLDING_WORDS_RE = /\b(?:hold|wait|not|don['’]?t|never|until|unless|after|before|when|once|if|or|instead|later|preview|draft|cancel|remove|keep|publish|email|list)\b/i;

// "Put the three new diary features live on the website and app?": only when the card names the website as the place.
const PLACED_FEATURE_RE = /^(?:the |these |this )?(?:(?:two|three|four|five|six|seven|eight|nine|ten|\d{1,2}) )?(?:new |updated |revised )?(?:(?:diary|stats|search|home page|show page) )?features?$/i;

/**
 * BRO-10283: the app rewrites a card's inner "quotes" as 'quotes' when it reports the tap, so the owner's yes on
 * Put the "Cast box" page live? was never read and he was asked again. Undo exactly that, for a card tap only.
 * Apostrophes (show's, '26, '90s, 'til) never open or close a title, and a span holding any holding word (or, before,
 * email...) is left alone: those words may be the card's own, between two apostrophes. Unpaired stays as it came (no yes).
 */
const TAPPED_TITLE_RE = /(^|[\s(])(?:'([^\s'"“”][^"“”\n]*?)'|‘([^\s‘’"“”][^"“”\n]*?)’)(?=$|[\s?.,!;:)])/g;
const ELISION_RE = /^(?:\d\ds?|tis|twas|til|em|n|cause|round|bout)\b/i;
const notATitle = (t) => /\s$/.test(t) || ELISION_RE.test(t) || HOLDING_WORDS_RE.test(t) || HOLDING_TITLE_RE.test(t);
export function asPosted(text) {
  const flat = String(text || '').replace(/\s+/g, ' ').trim();
  return flat.length > 320 ? flat : flat
    .replace(TAPPED_TITLE_RE, (all, before, a, b) => (notATitle(a || b) ? all : `${before}"${a || b}"`));
}
const asTapped = (text) => asPosted(String(text || '').replace(/["“”]/g, "'"));

export function visualCardAnswer(q, label) {
  const place = PLACE_RE.exec(q || '');
  if (!place) return releaseAnswer(q, label, false);
  const titles = (q.match(/"[^"]*"|“[^”]*”/g) || []).join(' ');
  const words = q.replace(/"[^"]*"|“[^”]*”/g, ' ');
  const both = (place[1] || place[2]) && /^yes,? (?:to )?both[.!]?$/i.test(label);
  return !HOLDING_WORDS_RE.test(words) && !HOLDING_TITLE_RE.test(titles) && releaseAnswer(q.replace(PLACE_RE, ' live?'), both ? 'Yes, ship both' : label, true);
}

function releaseAnswer(q, label, placed) {
  if (!q || q.length > 320 || NON_VISUAL_CARD_RE.test(q)) return false;
  // Keep the existing scope as an upper bound. Nothing below can admit a previously excluded topic.
  const request = q.replace(/"[^"]*"|“[^”]*”/g, ' ');
  if (!placed && !VISUAL_CARD_QUESTION_RE.test(q) && !(GO_LIVE_RE.test(request) && VISUAL_NOUN_RE.test(q))) return false;
  // Quoted titles are display copy, never a source of verbs. A quoted UI name can still be the object.
  const question = q.replace(/"([^"“”\n]+)"|“([^"“”\n]+)”/g, (_, a, b) => {
    const title = a || b;
    return !PRONOUN.test(title) && displaySubject(title) ? title : '«title»';
  })
    .replace(/«title» (?=wording\b|text\b|copy\b)/gi, '')
    .replace(/^confirm once more: /i, '');
  const publish = /^(?:should (?:we|I) )?(?:(?:ship|publish) (.+?)(?: live(?: now)?)?|(?:put|make) (.+?) live(?: now| on closed shows)?)\?$/i.exec(question);
  if (publish) {
    const subject = (publish[1] || publish[2]).replace(/^it: /i, '').replace(/ \(critic and audience lists\)$/i, '');
    const namedYes = !PRONOUN.test(subject) && /^yes[.!]?$/i.test(label);
    return (displaySubject(subject) || (placed && (TITLED_SUBJECT_RE.test(subject) || PLACED_FEATURE_RE.test(subject)))) && (SHIP_LABEL.test(label) || namedYes);
  }
  // A positive opinion or design preference is not a release. Require an explicit ship button.
  if (!SHIP_LABEL.test(label) || /^go live[.!]?$/i.test(label)) return false;
  if (/^use (?:this|these) (?:(?:new|updated|revised) )?(?:pages?|designs?|layouts?|(?:wording|text|copy) on (?:(?:the|UK tour|the tour|show) )?pages?)\?$/i.test(question)) return true;
  const assess = /^do(?:es)? (.+?) (?:look (?:right|good|ok(?:ay)?|ready)(?: on your phone| to put live)?|work well on mobile|match what you approved, ready to go live)\?$/i.exec(question);
  return !!assess && displaySubject(assess[1]);
}

/**
 * BRO-10228: the other half. A go-live card whose yes the push check cannot read makes the owner answer twice, so it is
 * refused BEFORE he is asked (scripts/lib/go-live-card-gate.mjs). null = fine to post.
 */
export function goLiveCardProblem({ question, options } = {}) {
  const q = asPosted(question);
  const labels = (Array.isArray(options) ? options : []).map((o) => String(o?.label || ''));
  const asked = q.replace(/"[^"]*"|“[^”]*”/g, ' ');
  if (!GO_LIVE_RE.test(asked) || NON_VISUAL_CARD_RE.test(q)) return null;
  // An app release is not a website release: never steer it into wording that would also release the website.
  if (/\b(?:app|iPhone|iOS|TestFlight)\b/i.test(asked) && !/\b(?:website|site)\b/i.test(asked)) return null;
  if (!VISUAL_NOUN_RE.test(q) && !/\b(?:website|site|app)\b/i.test(asked)) return null;
  // Readable as written AND as the tap comes back (BRO-10283).
  if (labels.some((l) => visualCardAnswer(q, l) && visualCardAnswer(asTapped(question), asTapped(l)))) return null;
  return 'The landing check cannot read a yes on this card, so the owner would be asked twice. Keep your other options and use one of these forms: '
    + '"Put these screens live?" or "Put the "<name of the page or feature>" page live on the website and app?" (it must end in page, screen, picture, section, tab, card or button, and the name must have no apostrophe and no word such as or, not, before, keep, list or email), with the yes option worded "Ship it".';
}

function unescapeXml(s) {
  return s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&#(\d{1,7}|x[0-9a-f]{1,6});/gi, (m, n) => { const c = Number(/^x/i.test(n) ? `0${n}` : n); return c <= 0x10ffff ? String.fromCodePoint(c) : m; }).replace(/&amp;/g, '&');
}
export function ownerWakeText(r, text) {
  if (process.env.THREAD_OWNER_TEXT_DISABLED === '1') return null;
  // A user record (the turn's opening message) or the queued_command attachment a message sent mid-turn arrives in.
  if (!r || (r.type !== 'user' && r.type !== 'queued_command')) return null;
  if (r.isMeta || r.isSidechain || r.isCompactSummary || r.isSynthetic || r.isVisibleInTranscriptOnly || r.turnCompanion) return null;
  if (!r.origin || r.origin.kind !== 'human' || r.projectsUserTurn !== true) return null;
  if (typeof text !== 'string' || !/^\s*<wake\b/.test(text)) return null;
  const parts = [];
  for (const m of text.matchAll(WAKE_MESSAGE_RE)) {
    const attrs = m[1];
    if (attrOf(attrs, 'trigger') !== 'true' || attrOf(attrs, 'from') !== 'human' || attrOf(attrs, 'trust') !== 'principal') continue;
    const body = unescapeXml(m[2]).trim();
    if (body) parts.push(body);
  }
  // Preserve a batch intact: combining a release tap with any other answer loses scope.
  const out = parts.join('\n');
  const pick = parts.length === 1 && CARD_PICK_RE.exec(out);
  if (pick && !CARD_CONTEXT_RE.test(pick[2]) && visualCardAnswer(asPosted(pick[2]), asPosted(pick[1]))) return pick[1];
  return out || null;
}

/** BRO-7851: a synthetic record that STARTS a turn the owner did not start (a notification, peer or subagent
 *  hand-back, wake, cross-session message, compaction). Mid-turn harness text (system reminders, skill bodies,
 *  slash-command echoes, Stop hook feedback, interrupt markers) is synthetic but does not end the owner's turn. */
const FOREIGN_TURN_TEXT_RE = /^\s*(?:This session is being continued from a previous conversation|<task-notification>|<wake\b|<agent-message\b|<cross-session-message\b|\[SYSTEM NOTIFICATION)/i;
export function isForeignTurnRecord(r, text) {
  if (!isSyntheticRecord(r, text)) return false;
  if (r && r.isCompactSummary) return true;
  const origin = r && (r.origin || r.attachment?.origin);
  if (origin && !HUMAN_ORIGIN_KINDS.has(origin.kind)) return true;
  return FOREIGN_TURN_TEXT_RE.test(text || '');
}

/** BRO-7738: the user turn a blocking Stop hook leaves after a closing message (walkTranscript marks it synthetic).
 *  A compaction summary that quotes one starts with "This session is being continued", so it does not match. */
const STOP_HOOK_FEEDBACK_RE = /^\s*Stop hook feedback:/;
export const isStopHookFeedback = (e) => !!e && e.kind === 'user_text' && e.synthetic === true && STOP_HOOK_FEEDBACK_RE.test(String(e.text || ''));

// Reference-attached detection — Claude Code surfaces user-attached images as:
//   - tool_result content blocks with type=image
//   - text blocks containing the marker "[Image #N]" with path "/var/folders/.../clipboard-*.png"
//   - assistant <image> tags in some contexts
const IMAGE_ATTACH_PATTERNS = [
  /\[Image #\d+\]/,
  /\/var\/folders\/[^\s)]*clipboard-[^\s)]*\.(png|jpg|jpeg|webp)/i,
  /\/private\/var\/folders\/[^\s)]*clipboard-[^\s)]*\.(png|jpg|jpeg|webp)/i,
];

// ── transcript walker ────────────────────────────────────────────────────────

// Yields events in order:
//   {kind: 'assistant_text', text, ts}
//   {kind: 'assistant_tool_use', name, input, id, ts}
//   {kind: 'user_text', text, ts}        // user-typed prompts
//   {kind: 'tool_result', tool_use_id, content, ts}
//   {kind: 'attachment', detail, ts}     // detected image-paste
//
// Tolerant: skips malformed lines, treats truncated last line gracefully.
// BRO-9330: a project-thread owner message becomes plain owner text (not synthetic, not a foreign turn).
function userTextEvent(r, text, ts, messageId) {
  const owner = ownerWakeText(r, text);
  if (owner !== null) return { kind: 'user_text', text: owner, ts, messageId, synthetic: false, foreignTurn: false, threadOwner: true };
  const event = { kind: 'user_text', text, ts, messageId, synthetic: isSyntheticRecord(r, text), foreignTurn: isForeignTurnRecord(r, text) };
  // Only the Codex recap uses this hint. Do not change general owner or approval semantics.
  if (r.bscRecapContext === true) event.bscRecapContext = true;
  return event;
}

export function walkTranscript(transcriptPath) {
  const events = [];
  if (!existsSync(transcriptPath)) return events;
  const text = readFileSync(transcriptPath, 'utf8');
  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    if (!line.trim()) continue;
    let r;
    try { r = JSON.parse(line); } catch { continue; }
    const mtype = r.type;
    const ts = r.timestamp || r.created_at || null;
    const msg = r.message || {};
    // messageId groups events that belonged to the same assistant turn so
    // queries like visual-claim-language can scan the in-flight turn (text
    // blocks that share a messageId with the gated tool_use), not just the
    // last-emitted assistant_text in the transcript. Required by the
    // in-flight NO-VERIFY fix — see queryVisualClaimLanguage.
    const messageId = msg.id || r.uuid || null;
    const content = Array.isArray(msg.content) ? msg.content : (msg.content != null ? [msg.content] : []);
    // BRO-7295: an owner message sent while a turn is running is stored by the
    // harness as a top-level `attachment` record (type queued_command), not as
    // a user record. Read it only from that harness-written record, never from
    // tool_result text (tool output is agent-controlled and could forge it).
    if (mtype === 'attachment' && r.attachment?.type === 'queued_command' && typeof r.attachment.prompt === 'string') {
      const t = r.attachment.prompt;
      // Only the owner's own mid-turn message becomes an event. Peer,
      // notification and other harness-queued prompts emit nothing, exactly as
      // before BRO-7295, so they cannot forge a typed /ship-check in
      // review-coverage or move the in-flight turn boundary.
      // The outer record must be a plain one too (not a sidechain, meta or synthetic copy).
      const outerPlain = !(r.isMeta || r.isSidechain || r.isCompactSummary || r.isSynthetic || r.isVisibleInTranscriptOnly || r.turnCompanion);
      const threadOwner = r.attachment.commandMode === 'prompt' && outerPlain ? ownerWakeText(r.attachment, t) : null;
      if (threadOwner !== null) {
        events.push({ kind: 'user_text', text: threadOwner, ts, messageId: r.uuid || null, midTurn: true, synthetic: false, threadOwner: true });
      } else if (r.attachment.commandMode === 'prompt' && !isSyntheticRecord(r, t) && !isSyntheticRecord(r.attachment, t)) {
        events.push({ kind: 'user_text', text: t, ts, messageId: r.uuid || null, midTurn: true, synthetic: false });
      }
      continue;
    }
    if (mtype === 'assistant') {
      for (const c of content) {
        if (!c || typeof c !== 'object') continue;
        if (c.type === 'tool_use') {
          events.push({ kind: 'assistant_tool_use', name: c.name, input: c.input || {}, id: c.id, ts, messageId });
        } else if (c.type === 'text') {
          events.push({ kind: 'assistant_text', text: c.text || '', ts, messageId });
        }
      }
    } else if (mtype === 'user') {
      for (const c of content) {
        if (!c || typeof c !== 'object') {
          // raw string content — treat as user text
          if (typeof c === 'string') events.push(userTextEvent(r, c, ts, messageId));
          continue;
        }
        if (c.type === 'tool_result') {
          const body = normalizeToolResultContent(c.content);
          events.push({ kind: 'tool_result', tool_use_id: c.tool_use_id, content: body, isError: c.is_error === true, ts, messageId });
          // Tool results may include image paths from attached files
          if (containsImageAttachment(body)) {
            events.push({ kind: 'attachment', detail: 'tool_result_image', ts, messageId });
          }
        } else if (c.type === 'text') {
          events.push(userTextEvent(r, c.text || '', ts, messageId));
          if (containsImageAttachment(c.text || '')) {
            events.push({ kind: 'attachment', detail: 'user_text_image_marker', ts, messageId });
          }
        } else if (c.type === 'image') {
          events.push({ kind: 'attachment', detail: 'image_block', ts, messageId });
        }
      }
    }
  }
  return events;
}

function normalizeToolResultContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map(p => (p && typeof p === 'object' && typeof p.text === 'string') ? p.text : (typeof p === 'string' ? p : '')).join('');
  }
  return content == null ? '' : String(content);
}

function containsImageAttachment(s) {
  if (!s) return false;
  return IMAGE_ATTACH_PATTERNS.some(re => re.test(s));
}

// ── query handlers ───────────────────────────────────────────────────────────

export function queryUiEditsWithoutVerdict(events) {
  // Walk from end. Return most-recent Edit/Write/NotebookEdit on a UI file.
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e.kind !== 'assistant_tool_use') continue;
    if (!['Edit', 'Write', 'NotebookEdit'].includes(e.name)) continue;
    const fp = e.input?.file_path || '';
    if (!fp) continue;
    if (UI_PATH_PATTERNS.some(re => re.test(fp))) {
      return { hasUiEdit: true, file_path: fp, ts: e.ts, tool: e.name };
    }
  }
  return { hasUiEdit: false };
}

// BRO-8718: a bare option letter ("A") answering a DECISION NEEDED block whose Option A is the yes.
// Fails toward asking: needs `after`, a block that is the LAST assistant text, newer than the verdict and about
// a visual push, and exactly one Option line for the letter whose name and downside carry a yes and no stop word.
const BARE_OPTION_RE = /^\s*(?:option\s+)?([A-Za-z])\s*[.!)]?\s*$/i;
const OPTION_YES_RE = /\b(?:yes|ship|put it live|go live|approve|land)\b/i;
const OPTION_STOP_RE = /\b(?:no|not|don't|dont|hold|wait|redo|change|cancel|skip|later|never|revert|undo|roll ?back|discard|delete|drop|migration|ask|before|until|unless|first|once|if|needs?|requires?|pending|confirm\w*|approval|after|tentative\w*|maybe|when|following|subject|provided|depends?|conditional\w*|provisional\w*|should|might|could|tbd)\b/i;
const OPTION_TOPIC_RE = /\b(?:visual|screenshots?|verdict)\b/i;
const OPTION_PUSH_RE = /\b(?:push|live|ship|deploy|land|release|publish)\b/i;
export function isBareOptionLetter(text) { return typeof text === 'string' && BARE_OPTION_RE.test(text); }
function optionLetterApproves(events, idx, after) {
  const e = events[idx];
  const m = BARE_OPTION_RE.exec(e.text || '');
  if (!m || after == null) return false;
  const t = Date.parse(e.ts || '');
  if (!(t >= Date.parse(after))) return false;
  const letter = m[1].toUpperCase();
  for (let i = idx - 1; i >= 0; i--) {
    const p = events[i];
    if (p.kind === 'user_text' && !p.synthetic) return false;
    if (p.kind !== 'assistant_text') continue;
    if (!(Date.parse(p.ts || '') >= Date.parse(after))) return false;
    const at = p.text.lastIndexOf('DECISION NEEDED');
    if (at < 0) return false;
    if (!(Date.parse(p.ts || '') <= t)) return false;
    const block = p.text.slice(at);
    const OPT_LINE = /^[ \t]*(?:[-*][ \t]*)?[*`]{0,2}Option[ \t]+([A-Za-z])[ \t]*[—–-][ \t]*([^:\n]+):/gim;
    const opts = [...block.matchAll(OPT_LINE)];
    if (!opts.length) return false;
    // Topic is the decision's own question (DECISION NEEDED up to its first Option line), never text before it
    // and never an option line, so an unrelated decision cannot borrow "screenshots are attached".
    const question = block.slice(0, opts[0].index);
    if (!OPTION_TOPIC_RE.test(question) || !OPTION_PUSH_RE.test(question)) return false;
    const mine = opts.filter((x) => x[1].toUpperCase() === letter);
    if (mine.length !== 1) return false;
    const k = opts.indexOf(mine[0]);
    // The option's text runs to the next Option line or the recommendation/default footer, so a continuation
    // line ("Do not deploy until revised") counts too.
    let end = k + 1 < opts.length ? opts[k + 1].index : block.length;
    const foot = block.slice(mine[0].index, end).search(/\n[ \t]*(?:My recommendation|Default)\b/i);
    if (foot >= 0) end = mine[0].index + foot;
    const name = mine[0][2];
    const rest = block.slice(mine[0].index + mine[0][0].length, end);
    return OPTION_YES_RE.test(name) && !OPTION_STOP_RE.test(name) && !OPTION_STOP_RE.test(rest);
  }
  return false;
}

const SHOT_EXT_RE = /\.(?:png|jpe?g|webp)$/i;
// BRO-9402: in a Claude project thread the owner sees screenshots through the thread's post_message/edit_message
// (attached image files, image links or an Artifact frame), never SendUserFile, so no thread shot was ever found and a
// yes given before /visual-qa wrote its verdict read as "older than the verdict".
const THREAD_SHOW_TOOLS = new Set(['mcp__hearthbot__post_message', 'mcp__hearthbot__edit_message']);
const defaultMtimeMs = (f) => { try { return statSync(f).mtimeMs; } catch { return NaN; } };
/** Did this tool call show the owner an image made after `sinceMs`? SendUserFile keeps its old rule (any image); a
 *  thread post needs at least one attached or linked image file written after the UI edit (an old or unrelated
 *  screenshot, or an Artifact frame nobody can date, is not proof the owner saw THIS change). */
export function showsOwnerImage(e, sinceMs = -Infinity, mtime = defaultMtimeMs) {
  if (!e || e.kind !== 'assistant_tool_use') return false;
  if (e.name === 'SendUserFile') {
    const files = Array.isArray(e.input?.files) ? e.input.files : [];
    return files.some((f) => typeof f === 'string' && SHOT_EXT_RE.test(f));
  }
  if (THREAD_SHOW_TOOLS.has(e.name)) {
    try { return shownVisuals(e.input || {}).files.some((f) => mtime(f) >= sinceMs); } catch { return false; }
  }
  return false;
}
/**
 * BRO-9220: the first screenshot the session sent to the owner AFTER the UI files last changed (uiMtimeMs). The owner's
 * yes that follows it approves this diff even when it came before visual-qa wrote its verdict (BRO-8705: asked twice).
 * BRO-9402: a thread post counts from its clean tool_result (delivered), so a yes sent while it was pending does not.
 * @returns {{index:number, ts:string}[]|null} every such shot, oldest first (the yes pairs with the last one before it)
 */
export function findShotAfterUiEdit(events, uiMtimeMs, { mtime = defaultMtimeMs } = {}) {
  if (!Number.isFinite(uiMtimeMs)) return null;
  const results = new Map();
  events.forEach((e, i) => { if (e.kind === 'tool_result' && !results.has(e.tool_use_id)) results.set(e.tool_use_id, i); });
  const out = [];
  for (let i = 0; i < events.length; i++) {
    const e = events[i];
    if (!showsOwnerImage(e, uiMtimeMs, mtime)) continue;
    if (e.name === 'SendUserFile') {
      if (Date.parse(e.ts || '') > uiMtimeMs) out.push({ index: i, ts: e.ts });
      continue;
    }
    const ri = results.get(e.id);
    const r = ri === undefined ? null : events[ri];
    if (!r || r.isError) continue;
    const ts = r.ts || e.ts;
    if (Date.parse(ts || '') > uiMtimeMs) out.push({ index: ri, ts });
  }
  out.sort((a, b) => a.index - b.index);
  return out.length ? out : null;
}

/** Why a later owner message neither gives nor takes back an approval, or null when it must be judged itself. */
function skippableReply(text) {
  if (isAskOnlyComplaint(text) || isAckOnly(text)) return 'aside';
  return isStatusQuestionOnly(text) ? 'question' : null; // BRO-9739
}

export function queryApprovalOf(events, hash, { after = null, shot = null } = {}) {
  const re = approvalRe(hash);
  if (!re) return { approved: false, reason: 'invalid hash' };
  // Find the LAST user_text the owner actually wrote: skip synthetic records
  // (compaction summaries, hook feedback, notifications, peer messages).
  // BRO-7295: after compaction the last user_text was the auto summary, so the
  // owner's real "yes" was never read.
  // BRO-9366 follow-up: a later owner message that only thanks us or only complains about being asked again does not
  // take back an earlier yes. Skip up to 3 such messages and judge the one before (every bound below applies to it).
  // A new question put to the owner after the yes ends the walk-back: a later "ok" may answer that question instead.
  let skips = 0;
  let newQuestionAfterYes = false;
  // BRO-9739: "Can I send the email yet?" after the owner tapped "Yes, ship it" hid the yes. A pure status question is
  // skipped the same way, but only a rules approval may stand behind it: an unclear earlier reply is not sent to the judge.
  let skippedQuestion = false;
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (skips > 0 && e.kind === 'assistant_tool_use' && /request_decision|AskUserQuestion|post_widget/.test(String(e.name || ''))) newQuestionAfterYes = true;
    if (e.kind === 'user_text' && !e.synthetic) {
      // An unrecognized card question cannot approve through rules or the judge.
      if (e.threadOwner && CARD_CONTEXT_RE.test(e.text)) return { approved: false, via: null, lastUserText: e.text.slice(0, 200), matchedHash: hash, tier: 'hard-stop', reason: 'decision card is not a visual approval' };
      if (newQuestionAfterYes) return { approved: false, via: null, lastUserText: String(e.text).slice(0, 200), matchedHash: hash, tier: 'hard-stop', reason: 'a new question was asked after this reply' };
      const skip = skips < 3 && process.env.ASK_COMPLAINT_SKIP_DISABLED !== '1' && !re.test(e.text) && !isPlainApproval(e.text) && skippableReply(e.text);
      if (skip) { skips++; if (skip === 'question') skippedQuestion = true; continue; }
      const exact = re.test(e.text);
      const plain = isPlainApproval(e.text);
      const viaLetter = !exact && !plain && optionLetterApproves(events, i, after);
      let approved = exact || plain || viaLetter;
      let reason;
      // Freshness: a plain yes must come after the verdict it approves was
      // written, so an old yes cannot green-light a newer verdict now that
      // synthetic records no longer act as a barrier.
      // BRO-9220: `shot` (findShotAfterUiEdit) lowers the bound for a plain/hash yes only, and only when that yes is the first
      // real owner message after the shot. Option letters and the judge keep the verdict bound.
      let plainAfter = after;
      const prior = (Array.isArray(shot) ? shot : shot ? [shot] : []).filter((x) => x && x.ts && x.index < i);
      const last = prior[prior.length - 1];
      if (last && (exact || plain)) {
        let firstAfterShot = true;
        for (let j = last.index + 1; j < i; j++) if (events[j].kind === 'user_text' && !events[j].synthetic) { firstAfterShot = false; break; }
        if (firstAfterShot) plainAfter = last.ts;
      }
      if (approved && plainAfter != null) {
        const a = Date.parse(plainAfter), t = Date.parse(e.ts || '');
        if (!(t >= a)) { approved = false; reason = 'owner reply is older than the verdict'; }
      }
      // BRO-7873: a reply the rules did not approve MAY go to the judge, but only if it passed the
      // shape checks and is newer than the verdict, and only when it is gray (never a hard stop).
      // BRO-8718: the judge has no decision context, so a bare letter is never gray.
      const tier = (rejectedByShape(e.text) || isBareOptionLetter(e.text)) ? 'hard-stop' : classifyOwnerReplyTier(e.text);
      // Freshness applies to the judge too: no timestamp, or a reply older than the verdict, is never judged.
      const fresh = after == null || Date.parse(e.ts || '') >= Date.parse(after);
      const judgeCandidate = !approved && !reason && fresh && tier === 'gray' && !skippedQuestion;
      return {
        approved,
        via: approved ? (exact ? 'hash' : viaLetter ? 'option-letter' : 'plain-affirmative') : null,
        lastUserText: e.text.slice(0, 200),
        matchedHash: hash,
        tier,
        ...(judgeCandidate ? { judgeCandidate: true, judgeText: e.text, judgeTs: e.ts || null } : {}),
        ...(reason ? { reason } : {}),
      };
    }
  }
  return { approved: false, reason: 'no user text in transcript' };
}

/**
 * BRO-7873: queryApprovalOf plus the LLM judge for gray replies. The judge module is loaded lazily:
 * this file is imported by many hooks that must not pay for it (or its spend meter) unless a gray
 * reply actually shows up. Any judge failure leaves the rules' answer untouched (ask the owner).
 * @param {object} [o] { judge, mode, logPath, fetchImpl, env, keys } test hooks, forwarded to judgeGrayReply
 */
export async function queryApprovalOfJudged(events, hash, opts = {}, o = {}) {
  const base = queryApprovalOf(events, hash, opts);
  const { judgeCandidate, judgeText, judgeTs, ...out } = base;
  if (!judgeCandidate) return out;
  try {
    const { judgeGrayReply } = await import('./owner-reply-judge.mjs');
    const r = await judgeGrayReply({ text: judgeText, ts: judgeTs, verdictHash: hash }, o);
    const detail = { judge: { decision: r.decision, mode: r.mode, provider: r.verdict.provider, confidence: r.verdict.confidence, error: r.verdict.error || null } };
    if (r.approved) return { ...out, approved: true, via: 'llm-judge', ...detail };
    return { ...out, ...detail };
  } catch (e) {
    return { ...out, judge: { decision: 'ask', error: String(e?.message || e).slice(0, 80) } };
  }
}

// Exempting a script from the push gate is an ASSERTION, and this is where it
// is recorded. Nothing here infers anything from a filename or from a file's
// contents.
//
// Three rounds of adversarial review killed the inference approach. The first
// cut trusted the NAME, and `scripts/audit-push-to-main.js` — a file named
// audit-* that really pushes — walked straight through. The next two cuts READ
// the file and looked for a push primitive, and review kept producing valid
// bypasses faster than they could be closed: a generator method whose line
// begins with `*` (indistinguishable from a JSDoc line), an exec call split
// across lines from the command string it runs, a command assembled by
// `["git","push"].join(" ")`, eval, a require() of some other module that
// pushes, and a symlink out of the tree. That is not a heuristic with a few
// holes left in it; deciding whether a program pushes is the halting problem
// wearing a regex, and each round of patching bought a narrower bypass rather
// than none.
//
// So: an explicit allowlist of exact repo-relative paths. A script is exempt
// because it is written down here, not because of anything it is named or
// appears to contain. Adding an entry is a reviewed edit to gated
// infrastructure (scripts/lib/** is rule-18 scope), which is exactly the
// checkpoint the inference version was missing — an agent can no longer exempt
// its own pushing script by naming it audit-something.
//
// Entries below are the read-only advisory audits and JS test harnesses that
// the gate was blocking (BRO-3046). Deliberately NOT listed: every *.sh
// harness under scripts/lib/ — push-mutex.race-test.sh and
// push-with-retry.stranded-commit-cascade.test.sh really do run `git push`
// (against their own `mktemp -d` bare remotes, but the gate cannot see that
// distinction and should not pretend to). They were gated before this change
// and stay gated.
const READONLY_SCRIPT_ALLOWLIST = new Set([
  'scripts/audit-push-retry-budgets.js',
  'scripts/audit-push-core-data-audit-gap.js',
  'scripts/audit-push-core-data-audit-gap.test.mjs',
  'scripts/audit-outputs-after-push.py',
  'scripts/check-push-ledger.js',
  'scripts/lib/audit-push-retry-budgets.js',
  'scripts/lib/audit-push-retry-budgets.test.mjs',
  'scripts/lib/push-content-survival.test.mjs',
  'scripts/lib/push-rebase-progress.test.mjs',
  'scripts/lib/push-retry-deadman.test.mjs',
  'scripts/lib/push-retry-ci-detection.test.mjs',
  'scripts/lib/run-push-audits.test.mjs',
  'scripts/lib/test-yml-push-paths.js',
  'scripts/pre-push.test.mjs',
]);

// Is this command token one of the allowlisted read-only scripts?
//
// Normalises a leading `./` only. An absolute path, any `..`, or any other
// spelling is NOT matched — the answer is then "not allowlisted", the token
// stays, and the gate fires. Every uncertainty resolves toward gating.
//
// `repoRoot` is accepted so a caller (and the colocated test) can additionally
// require that the path resolves inside this checkout and is not a symlink
// pointing out of it. Passing null skips only that filesystem check; the
// allowlist itself still governs.
function isAllowlistedReadOnlyScript(token, repoRoot) {
  try {
    const rel = String(token).replace(/^\.\//, '');
    if (!READONLY_SCRIPT_ALLOWLIST.has(rel)) return false;
    if (!repoRoot) return true;
    // A symlink at an allowlisted path could point at a pushing script, so
    // resolve it and require the real file to still live under <root>/scripts.
    const full = join(repoRoot, rel);
    if (!existsSync(full)) return false;
    const real = realpathSync(full);
    return real.startsWith(join(realpathSync(repoRoot), 'scripts'));
  } catch {
    return false;
  }
}

export function queryPushIngress(command, opts = {}) {
  if (!command) return { isPush: false, reason: 'no command' };
  const repoRoot = opts.repoRoot !== undefined ? opts.repoRoot : CANONICAL_REPO_ROOT;
  // Scrub read-only script tokens first, then match. Order matters: scrubbing
  // removes only the verified-read-only token, so any real push elsewhere in a
  // compound command (`node scripts/audit-x.js && git push`) still matches.
  // A candidate is scrubbed only if it is on the explicit allowlist above —
  // nothing is inferred from the name or the contents.
  const scrubbed = String(command).replace(READONLY_SCRIPT_TOKEN_RE, (tok) =>
    isAllowlistedReadOnlyScript(tok, repoRoot) ? ' ' : tok
  );
  const matched = PUSH_INGRESS_RE.test(scrubbed);
  return { isPush: matched, command: command.slice(0, 200), matched };
}

export function queryReferenceAttached(events) {
  for (const e of events) {
    if (e.kind === 'attachment') return { attached: true, detail: e.detail };
  }
  return { attached: false };
}

// Find the assistant text block(s) belonging to the in-flight turn — the
// stretch of assistant activity that started after the most recent user
// message and includes the gated tool_use.
//
// /ship-check 2026-05-26 (Codex P1, Claude P2-3) flagged the strict-messageId
// version: when CC splits one logical turn across two assistant messages
// (long output streamed in multiple records), the earlier message's text was
// classified as prior-turn and missed. Result: NO-VERIFY in message 1, Bash
// in message 2 → gate fired despite the in-flight bypass intent.
//
// Fix: walk forward from the LAST user_text/user attachment, collecting all
// assistant_text events until we hit the gated tool_use. That's the logical
// "current turn" regardless of how many message records it spans.
//
// When `toolUseId` is omitted or no matching turn is found, fall back to the
// last assistant_text in the transcript (legacy behaviour).
function findRelevantAssistantTexts(events, toolUseId) {
  if (toolUseId) {
    // Locate the tool_use event index.
    let toolUseIdx = -1;
    for (let i = 0; i < events.length; i++) {
      const e = events[i];
      if (e.kind === 'assistant_tool_use' && e.id === toolUseId) {
        toolUseIdx = i;
        break;
      }
    }
    if (toolUseIdx >= 0) {
      // Find the most recent user_text BEFORE the tool_use; the in-flight
      // turn is everything between (exclusive) and the tool_use (exclusive).
      let lastUserIdx = -1;
      for (let i = toolUseIdx - 1; i >= 0; i--) {
        if (events[i].kind === 'user_text' || events[i].kind === 'attachment') {
          lastUserIdx = i;
          break;
        }
      }
      const inFlight = events.slice(lastUserIdx + 1, toolUseIdx)
        .filter(e => e.kind === 'assistant_text');
      if (inFlight.length > 0) return { texts: inFlight, scope: 'in-flight-turn' };
    }
  }
  // Fallback: last assistant_text in the transcript.
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i].kind === 'assistant_text') return { texts: [events[i]], scope: 'last-assistant-text' };
  }
  return { texts: [], scope: 'none' };
}

export function queryVisualClaimLanguage(events, { toolUseId } = {}) {
  // Scan the in-flight assistant turn (the message containing the gated
  // tool_use) when toolUseId is provided AND that turn has text blocks.
  // Otherwise scan the last assistant text. The reported `scope` reflects
  // which path was actually taken, not just what the caller requested.
  const { texts: relevantTexts, scope } = findRelevantAssistantTexts(events, toolUseId);
  if (relevantTexts.length === 0) {
    return { hasClaim: false, reason: 'no assistant text', scope };
  }
  // Concatenate so a NO-VERIFY in any text block of the same turn counts.
  const concatenated = relevantTexts.map(e => e.text || '').join('\n');
  const hasOverride = /NO-VERIFY:\s+\S+/.test(concatenated);
  const match = VISUAL_CLAIM_RE.exec(concatenated);
  let hasClaim = false;
  let inUiContext = false;
  if (match) {
    const start = Math.max(0, match.index - 80);
    const end = Math.min(concatenated.length, match.index + match[0].length + 80);
    const window = concatenated.slice(start, end);
    inUiContext = UI_CONTEXT_RE.test(window);
    const lastSentenceStart = Math.max(
      concatenated.lastIndexOf('.'), concatenated.lastIndexOf('!'),
      concatenated.lastIndexOf('?'), concatenated.lastIndexOf('\n\n'),
    );
    const isFinalSentence = match.index > lastSentenceStart;
    hasClaim = (inUiContext || isFinalSentence) && !hasOverride;
  }
  return {
    hasClaim,
    rawClaim: !!match,
    inUiContext,
    hasNoVerify: hasOverride,
    textPreview: concatenated.slice(0, 200),
    scope,
  };
}

// Generic in-flight bypass-token detection (2026-07-12, Notion 39c637c5):
// true iff the in-flight assistant turn (or last assistant text) contains a
// line starting `<TOKEN>: <reason>` with a reason of ≥15 chars — the same bar
// finish-line-gate.sh sets for NO-SHIP-CHECK. Line-anchored so a quoted
// mention of the token mid-sentence doesn't count. Used by
// pre-push-review-gate.sh for its NO-SHIP-CHECK escape hatch.
export function queryBypassToken(events, { token, toolUseId } = {}) {
  const safe = String(token || '').replace(/[^A-Z0-9-]/gi, '');
  if (!safe) return { hasBypass: false, reason: 'invalid token' };
  const { texts, scope } = findRelevantAssistantTexts(events, toolUseId);
  if (texts.length === 0) return { hasBypass: false, reason: 'no assistant text', scope };
  const concatenated = texts.map(e => e.text || '').join('\n');
  // Strip fenced code blocks so a quoted example can't satisfy the bypass
  // (same defense finish-line-gate.sh applies to its tokens).
  const stripped = concatenated.replace(/```[\s\S]*?```/g, '');
  const m = new RegExp(`^\\s*${safe}:\\s*(.{15,})`, 'm').exec(stripped);
  return {
    hasBypass: !!m,
    line: m ? m[0].trim().slice(0, 200) : null,
    scope,
  };
}

/**
 * BRO-7850 (advisory): did the OWNER, in their latest message, type "NO-VERIFY: <reason>"?
 * Scoped to the last non-synthetic user_text so an old owner NO-VERIFY (for another gate)
 * cannot excuse a later agent-typed bypass. Fenced code is stripped like queryBypassToken.
 */
export function queryOwnerNoVerify(events) {
  let last = null, lastIdx = -1;
  events.forEach((e, i) => { if (e.kind === 'user_text' && !e.synthetic) { last = e; lastIdx = i; } });
  if (!last) return { ownerTyped: false, reason: 'no user text' };
  const stripped = String(last.text || '').replace(/```[\s\S]*?```/g, '');
  if (!/NO-VERIFY:\s+\S/.test(stripped)) return { ownerTyped: false };
  // BRO-7851 cousin: an owner NO-VERIFY from a turn a notification/hand-back/compaction has since replaced
  // does not cover a bypass typed in the later, agent-driven turn.
  if (events.slice(lastIdx + 1).some(e => e.kind === 'user_text' && e.synthetic && e.foreignTurn)) {
    return { ownerTyped: false, reason: 'owner NO-VERIFY is from a superseded turn' };
  }
  return { ownerTyped: true };
}

/**
 * BRO-7851 (advisory, CLAUDE.md 19): did the override the gate is about to honor come from the owner's CURRENT
 * turn, in their own words? queryOverrideActiveForPush reads only the last owner message, so an override from a turn
 * that a notification, hand-back, wake or compaction has since replaced still passes, and so does a line the agent
 * wrote for the owner to paste back. Never changes `.override`; the CLI logs a would-block row when not genuine.
 * @param {Array} events walkTranscript output
 * @param {number} ownerIdx index in `events` of the owner user_text that matched the override
 * @returns {{genuine: boolean, reasons: string[]}}
 */
export function classifyOverrideProvenance(events, ownerIdx) {
  const reasons = [];
  if (!(ownerIdx >= 0) || !events[ownerIdx]) return { genuine: false, reasons: ['no-owner-message'] };
  if (events.slice(ownerIdx + 1).some(e => e.kind === 'user_text' && e.synthetic && e.foreignTurn)) {
    reasons.push('foreign-turn-after-override');
  }
  // The assistant turn just before the owner message (back to the previous turn start, owner or foreign).
  for (let i = ownerIdx - 1; i >= 0; i--) {
    const e = events[i];
    if (e.kind === 'user_text' && (!e.synthetic || e.foreignTurn)) break;
    if (e.kind === 'assistant_text' && /ship immediately for:\s*\S/i.test(e.text || '')) {
      reasons.push('agent-suggested-phrase');
      break;
    }
  }
  return { genuine: reasons.length === 0, reasons };
}

export function queryOverrideActiveForPush(events, { sessionId, consume = false, markerNs = null } = {}) {
  // Find LAST user_text. Check for "ship immediately for: <reason>".
  // Per /ship-check round 2 P0-3, reject matches that are negated in the same
  // line ("do NOT ship immediately for: X"). The OVERRIDE_RE requires the
  // phrase to start a line (line-head or list-marker); we additionally
  // inspect the text preceding the match for a negation token within 30 chars.
  let matched = false;
  let preview = '';
  let text = '';
  let matchIndex = -1;
  let ownerIdx = -1;
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e.kind === 'user_text' && !e.synthetic) {
      ownerIdx = i;
      text = e.text || '';
      const m = OVERRIDE_RE.exec(text);
      if (m) {
        // Examine the same line (from previous newline to the match) for negation.
        const lineStart = text.lastIndexOf('\n', m.index - 1) + 1;
        const beforeMatch = text.slice(lineStart, m.index);
        if (!NEGATION_RE.test(beforeMatch)) {
          matched = true;
          matchIndex = m.index;
        }
      }
      preview = text.slice(0, 200);
      break;
    }
  }
  if (!matched) return { override: false, reason: 'no override phrase in last user text (or matched but negated)' };
  const provenance = classifyOverrideProvenance(events, ownerIdx);
  if (!sessionId) return { override: true, reason: 'matched but no sessionId — caller must scope per-session', provenance };
  const marker = markerPath(sessionId, markerNs);
  if (existsSync(marker)) return { override: false, reason: 'override already consumed for this session', marker };
  if (consume) {
    // Atomic create: open with O_CREAT|O_EXCL so two simultaneous consumers
    // can't both pass the existsSync check.
    try {
      const fd = openSync(marker, 'wx');
      writeSync(fd, JSON.stringify({ ts: new Date().toISOString(), preview }));
      closeSync(fd);
      return { override: true, consumed: true, marker, provenance };
    } catch (err) {
      // EEXIST: another process won the race
      return { override: false, reason: 'override race lost — another consumer claimed marker', marker };
    }
  }
  return { override: true, consumed: false, marker, preview, provenance };
}

// markerNs gives each gate its own one-shot consume marker: without it, the
// visual gate (runs first in the hook list) would consume the user's single
// "ship immediately for:" and the review gate would then see it as spent and
// block the very push the user just authorized.
function markerPath(sessionId, markerNs = null) {
  // diacritic-guard-ok: session id and gate namespace are ASCII ids we mint
  const safe = String(sessionId).replace(/[^a-zA-Z0-9_-]/g, '_');
  // diacritic-guard-ok: gate namespace is a hardcoded ASCII label
  const ns = markerNs ? String(markerNs).replace(/[^a-zA-Z0-9_-]/g, '_') + '-' : '';
  return join(tmpdir(), `visual-qa-override-consumed-${ns}${safe}`);
}

// ── CLI ──────────────────────────────────────────────────────────────────────

function parseCliArgs(argv) {
  const args = {};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') { args.help = true; continue; }
    const eq = a.indexOf('=');
    if (eq >= 0 && a.startsWith('--')) {
      args[a.slice(2, eq)] = a.slice(eq + 1);
    } else if (a.startsWith('--')) {
      args[a.slice(2)] = argv[++i];
    } else {
      positional.push(a);
    }
  }
  args._ = positional;
  return args;
}

function printHelp() {
  console.log(`Usage: node scripts/lib/transcript-scan.mjs --transcript=<path> --query=<mode> [options]

Queries:
  ui-edits-without-verdict          find most-recent UI-file Edit/Write
  approval-of <hash> [--after=ISO|--after-file=PATH]  check if the owner's last real msg approves (skips compaction/hook/notification records; --after = verdict time)
  push-ingress --command=<cmd>      check if cmd is a push-ingress
  reference-attached                check if any user msg has an image attachment
  visual-claim-language             check if assistant msg makes visual-correctness claim
    --tool-use-id=<id>                scope to the in-flight turn containing this tool_use
                                       (otherwise: last assistant_text in transcript)
  bypass-token                      check in-flight turn for a "<TOKEN>: <reason ≥15 chars>" line
    --token=<TOKEN>                   e.g. NO-SHIP-CHECK
    --tool-use-id=<id>                scope to the in-flight turn containing this tool_use
  owner-no-verify                   (advisory, BRO-7850) did the owner's latest message type NO-VERIFY: <reason>
  override-active-for-push          check for "ship immediately for: <reason>"
    --session-id=<id>                 required for override scoping
    --marker-ns=<ns>                  namespace the consume marker (one per gate)
    --consume                         write the consume marker if matched
    --advisory-log=<path>             (BRO-7851) where the would-block row goes when the override is not from the
                                       owner's current turn (default \$CLAUDE_LOG_DIR or ~/.claude/logs/visual-gate-bypass.log)

All queries print JSON to stdout. Exit 0 success / 1 bad args / 2 transcript missing.`);
}

async function main() {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.help) { printHelp(); process.exit(0); }
  if (!args.query) { console.error('ERROR: --query is required'); process.exit(1); }

  // push-ingress doesn't need a transcript path.
  if (args.query === 'push-ingress') {
    console.log(JSON.stringify(queryPushIngress(args.command || '')));
    process.exit(0);
  }

  if (!args.transcript) { console.error('ERROR: --transcript is required'); process.exit(1); }
  if (!existsSync(args.transcript)) { console.error(`ERROR: transcript not found: ${args.transcript}`); process.exit(2); }

  const events = walkTranscript(args.transcript);

  let result;
  switch (args.query) {
    case 'ui-edits-without-verdict':
      result = queryUiEditsWithoutVerdict(events);
      break;
    case 'approval-of': {
      const hash = args.hash || args._[0];
      if (!hash) { console.error('ERROR: approval-of needs a hash (positional or --hash=)'); process.exit(1); }
      // --after-file: the verdict file's mtime (BRO-7295). An unreadable file means no freshness bound.
      let after = args.after || null;
      if (!after && args['after-file']) { try { after = statSync(args['after-file']).mtime.toISOString(); } catch { /* no bound */ } }
      // BRO-7873: the judge may wait on an LLM call (each provider has its own timeout); cap the whole scan here, not in the hook.
      // Empty output already means "not approved" to the push gate, so a stalled scan fails toward asking.
      setTimeout(() => process.exit(0), 11000);
      // BRO-9220: --ui-files + --cwd (the hook passes them only when the verdict passes and is current for this diff).
      let shot = null;
      if (args['ui-files'] && args['shot-bound'] !== 'off') {
        const cwd = args.cwd || process.cwd();
        let m = 0, ok = true;
        for (const f of String(args['ui-files']).split(/[,\n]/).filter(Boolean)) { try { m = Math.max(m, statSync(`${cwd}/${f}`).mtimeMs); } catch (e) { if (e?.code !== 'ENOENT') ok = false; /* a deleted file has no mtime to compare */ } }
        if (ok && m > 0) shot = findShotAfterUiEdit(events, m);
      }
      result = await queryApprovalOfJudged(events, hash, { after, shot });
      break;
    }
    case 'reference-attached':
      result = queryReferenceAttached(events);
      break;
    case 'visual-claim-language':
      result = queryVisualClaimLanguage(events, { toolUseId: args['tool-use-id'] });
      break;
    case 'bypass-token':
      if (!args.token) { console.error('ERROR: bypass-token needs --token='); process.exit(1); }
      result = queryBypassToken(events, { token: args.token, toolUseId: args['tool-use-id'] });
      break;
    case 'owner-no-verify':
      result = queryOwnerNoVerify(events);
      // Advisory (BRO-7850): the push gate passes --advisory-log so the would-block row is written here
      // (keeps the hook file at its line ceiling). Any failure here is swallowed; it never affects the push.
      if (args['advisory-log'] && result.ownerTyped === false) {
        try { appendFileSync(args['advisory-log'], `${Math.floor(Date.now() / 1000)}\twould-block-agent-typed-no-verify\t${String(args.note || '').slice(0, 160)}\n`); } catch { /* advisory only */ }
      }
      break;
    case 'override-active-for-push':
      result = queryOverrideActiveForPush(events, {
        sessionId: args['session-id'],
        markerNs: args['marker-ns'] || null,
        consume: args.consume === '' || args.consume === 'true' || (args.consume !== undefined && args.consume !== 'false'),
      });
      // Advisory (BRO-7851): an override honored from a stale or agent-suggested turn gets a would-block row.
      // Written here (default log beside the gate's bypass log) so no hook changes; never affects `.override`.
      if (result.override === true && result.provenance && result.provenance.genuine === false) {
        try {
          const logPath = args['advisory-log'] || join(process.env.CLAUDE_LOG_DIR || join(homedir(), '.claude', 'logs'), 'visual-gate-bypass.log');
          mkdirSync(dirname(logPath), { recursive: true });
          appendFileSync(logPath, `${Math.floor(Date.now() / 1000)}\twould-block-override-not-owner-turn\t${args['marker-ns'] || 'visual-gate'}:${result.provenance.reasons.join(',')}\n`);
        } catch { /* advisory only */ }
      }
      break;
    default:
      console.error(`ERROR: unknown query "${args.query}"`);
      process.exit(1);
  }

  console.log(JSON.stringify(result));
  process.exit(0);
}

// Only run main when invoked directly (not when imported by tests).
const __isMain = isMainModule(import.meta.url);
if (__isMain) {
  main().catch(err => { console.error(`FATAL: ${err?.stack || err}`); process.exit(1); });
}
