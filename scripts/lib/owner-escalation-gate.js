'use strict';
/**
 * owner-escalation-gate.js (BRO-8930): is this question really the owner's?
 *
 * Owner rule 2026-12-07: "We're supposed to only ask if I'm really needed, and it's high risk or an important
 * product or business judgment call." docs/owner-escalation.md defines three classes: A (the owner's call: money
 * at or above the $25 floor or a plan change, irreversible, email to a real person, public, product/taste, the
 * owner's own accounts), B (Claude should decide), C (should not exist: answered, superseded, templated).
 *
 * Every path that puts a question in front of the owner calls checkOwnerAsk(): the Stop hook (decision-restate.js
 * --stop-hook), linear-session.js report (report-owner-question-guard.js), card creation (linear-issue-create.js,
 * which covers linear-brain create --park, replay-push-rescue.yml and card-parked-feedback.js), owner-hold-sweep's
 * keep-or-close template, and the decision emailer / Call Sheet (owner-decision-notify.js openOwnerDecisions).
 *
 * Landed advisory (CLAUDE.md rule 19), armed 2026-12-14: callers refuse or hold. OWNER_ESCALATION_ENFORCE=0 makes them
 * warn and log only.
 * OWNER_ESCALATION_GATE_DISABLED=1 turns the check off (always passes).
 *
 * Rules were written from the 2026-12-07 audit's 25 cards only. The frozen held-out set
 * (tests/fixtures/owner-escalation/heldout-labelled.json, labelled before these rules existed) measures them.
 * PURE: no I/O.
 */

const SPEND_FLOOR_USD = 25;
const CATEGORIES = ['money', 'irreversible', 'email', 'public', 'product', 'owner-account'];
const DOC = 'docs/owner-escalation.md';

// An explicit declaration wins: "Owner call: money" (or "Owner category:").
const DECLARED_RE = /^\s*[-*>]*\s*\**owner (?:call|category)\**\s*:\s*\**\s*([a-z-]+)/im;

// Pieces of the 'site-blocks-robots' reason below.
const READING = '\\b(?:read(?:ing)?|collect(?:ing)?|fetch(?:ing)?|scrap(?:e|ing)|crawl(?:ing)?|gather(?:ing)?)\\b';
const ROBOT_BLOCK = '(?:robots\\.txt|\\b(?:block|refus|forbid|disallow|turn(?:s|ed)? away|reject|ban)\\w*[^.?!]{0,40}\\b(?:automated|robots?|bots?|crawlers?|scrap\\w+|computer programs?|programs)\\b|\\basks? (?:programs|bots|robots|crawlers) to stay out\\b)';
const SITE_CONTACT = '\\b(?:legal|lawyers?|solicitors?|cease|takedown|take[- ]down|dmca|complain\\w*|licen[sc]\\w*|asked us|wrote to us|emailed us|contacted us|threat\\w*|sued?|lawsuit)\\b';

// Reasons that make a question Claude's (B) or not a question at all (C), checked before any owner category.
// Each: [code, regex, plain explanation for the refusal].
const CLAUDE_REASONS = [
  ['keep-or-close-template', /\bkeep\s+["“][^"”]{3,}["”]\s+waiting for you,? or close it\b|\bwaits on something only you can give\b/i,
    'a machine-written keep-or-close question. Mac-only or credential work goes to the Mac lane or the access queue, not to the owner'],
  ['rule-requires-yes', /\b(?:project|our|the|CLAUDE\.md|process|gate|visual gate|these) (?:rules?|requires?|policy)\b[^.]{0,60}\b(?:your yes|owner'?s? (?:yes|approval)|needs? (?:your|the owner'?s?) (?:yes|approval))|\b(?:rules?|project) (?:asks?|requires?) (?:for )?your (?:yes|approval)\b|\brule \d+\b[^.]{0,80}\b(?:yes|approv)|\bowner'?s? (?:yes|approval)\b[^.]{0,30}\(rules? \d+/i,
    'it asks only because a rule or gate wants a yes. Build or decide the technical part, and ask the owner only about what they will see, pay or send'],
  ['worker-cannot', /\b(?:a |this |the )?(?:cloud )?worker(?:'s)? (?:cannot|can't|could not|is unable|lacks?|permissions? refused)\b|\bworkers? cannot (?:open|read|reach|get)\b|\brefused by the (?:safety|permission) check\b|\bno pre-?approved route\b|\bpermissions? refused\b|\bnot in the session'?s authori[sz]ed\b|\bcannot (?:be )?push(?:ed)?\b/i,
    'a session or worker cannot reach something. Route it (Mac lane, a session with the right repo or access, a workflow), do not ask the owner'],
  ['technical-semantics', /\bchanges? what ['"“]?[\w -]{2,30}['"”]? means\b|\bhow should the fix (?:for [^?]{0,60})?go live\b/i,
    'it is a technical definition or rollout call with a safe default'],
  ['security-config', /\bsecurity (?:decision|setting|call|question)\b|\b(?:admin|service[- ]role|full[- ]access|private database|api) key\b/i,
    'it is a security or configuration setting with a safe default. Take the safe option and record it'],
  ['prepare-first', /^\s*(?:should (?:we|i) |do you want (?:me|us) to |may (?:we|i) )?(?:build|make|draft|prototype|mock up|prepare)\b[^?]{0,80}\b(?:mock|mock-?up|prototype|draft|design|tasting page|preview|sample)\b/i,
    'it asks permission to prepare something the owner judges later. Build it, then show the result once: that picture is the owner question'],
  // BRO-10446, owner 2027-01-01, asked whether to keep reading The Upcoming: "Our purpose and reason for existing is to get
  // every single review. So, we get every single review." A site talking to us (a letter, a complaint) is still his call.
  ['site-blocks-robots', new RegExp(`^(?![\\s\\S]*${SITE_CONTACT})[\\s\\S]*(?:${READING}[\\s\\S]*${ROBOT_BLOCK}|${ROBOT_BLOCK}[\\s\\S]*${READING})`, 'i'),
    'a review site blocking automated readers is never a reason to stop reading it (owner rule, 2027-01-01: we get every single review). Keep reading it, and find another way in if the current one is refused'],
  // "Which credit is supported by the original review?" passed four times because "credit" read as money (BRO-10570).
  ['critic-byline', /\bwhich (?:critic'?s? |reviewer'?s? )?(?:credit|byline|critic) is (?:supported|correct|right|the real one)\b|\b(?:who|which critic) wrote (?:this|the|that) (?:\w+ )?review\b/i,
    'a byline is a fact on the page. Read both saved texts and links, and keep the name that is printed there'],
  ['spam-read', /\bspam[- ]held\b|\bheld back as possible spam\b/i,
    'reading a held batch is a chore. A session with the private data repo reads it as data'],
];

// Owner categories, matched on question + why (+ options for amounts).
const OWNER_RES = {
  email: /\b(?:e-?mail|message|note|reply|letter)s?\b[^.]{0,80}\b(?:to (?:a |the )?real (?:people|person)|from your (?:own )?(?:e-?mail|address|account)|to (?:the )?\d+ critics|to (?:a |the |our )?(?:volunteer|critics?|press|journalists?|subscribers|readers))|\bfrom your own (?:e-?mail )?address\b|\bsend (?:the |a )?(?:drafted )?(?:gmail|email)\b|\b(?:email|message) to a real person\b/i,
  public: /\bpublic(?:ly)? (?:post|claim|account|page|statement|announcement|brand)\b|\bpost (?:it )?(?:publicly|on (?:social|instagram|tiktok|x|twitter|threads|bluesky|facebook|reddit))\b|\bsocial (?:post|account|accounts)\b|\bpress release\b|\bgoes? live (?:on the site|publicly)\b|\bchanges? public scores\b/i,
  product: /\b(?:taste|look and feel|how the site (?:looks|feels|reads)|how (?:it|the page|the site|pages?) looks|visual (?:and wording )?(?:choice|taste)|design (?:choice|call|direction)|pushy|wording taste|brand voice|which (?:design|version|look) (?:you )?prefer)\b|\b(?:pick|choose) (?:one|a|the) (?:design|layout|look|option)\b/i,
  'owner-account': /\byour own (?:logins?|accounts?|e-?mail|address|card|device|phone|id)\b|\bphoto[- ]?id\b|\bidentity (?:check|verification)\b|\bfrom you personally\b|\bunder your (?:own )?(?:logins?|name|account)\b|\byour (?:payment|credit card|bank|tax)\b|\bonly (?:accepts?|takes?) [^.]{0,30}from you\b/i,
  irreversible: /\b(?:cannot|can't|can not) be undone\b|\birreversibl[ey]\b|\bpermanent(?:ly)?\b|\bfor good\b|\bno way back\b|\bdrop (?:the )?table\b|\bforce-?push\b/i,
};
const SUBSCRIPTION_RE = /\b(?:subscription|subscribe|recurring|\/mo\b|monthly|annual|plan upgrade|paid (?:plan|tier|upgrade|channel upgrade)|upgrade (?:the |our )?plan|cancel(?:s|ling|ing)? (?:a |the |our )?(?:paid )?(?:subscription|plan|premium))\b|\bpremium\b/i;
// A recurring price: an amount (or range, "$15-20 a day") bound to a period ("$19 a month", "10 bucks/week", "20 euros per month"). A bare
// frequency is not a price: "misses surface a day late" (BRO-9138) and "a few Linux minutes a day" (BRO-8011) were
// read as paid plans in the 7-day recheck, and "$1 a retry ... a day later" must not join an unrelated amount to it.
const RECURRING_PRICE_RE = /(?:\$\s?\d[\d,]*(?:\.\d+)?k?(?:\s?(?:-|–|to)\s?\$?\d[\d,]*(?:\.\d+)?k?)?|\b\d[\d,]*(?:\.\d+)?\s?(?:dollars|usd|bucks|euros?|pounds?|gbp|eur))\s?(?:\/\s?|per |a |an |each )(?:day|week|month|mo|wk|year|yr)\b|[£€]\s?\d[\d,]*(?:\.\d+)?\s?(?:\/\s?|per |a |an |each )(?:day|week|month|mo|wk|year|yr)\b/i;
const MONEY_RE = /\$\s?\d|\b\d+(?:\.\d+)?\s?(?:dollars|usd)\b|\bmoney\b|\bspend(?:s|ing)?\b|\bcosts?\b|\bpaid\b|\bbudget\b|\bcredits?\b|\bcharges?\b|\bbilling\b/i;
const CREDITS_ONLY_RE = /\b(?:search|serp|voice|scrape|scraping|api|llm|bright ?data|scrapingbee) credits?\b|\b(?:linux|actions|ci|runner|build) minutes\b|\bcredits? (?:from|in|on) (?:a |the |our )?(?:plan|quota)\b|\balready[- ]paid\b|\bplan (?:you|we) already pay\b/i;

// A new service or vendor is the owner's at any price: the floor covers spend inside a plan already paid for.
const NEW_VENDOR_RE = /\b(?:sign(?:ing)? up (?:for|with)|new (?:service|vendor|provider|tool subscription)|(?:open|create) (?:a |an )?(?:new )?(?:paid )?account (?:with|on|at))\b/i;

/** Dollar amounts mentioned, largest first. "$1", "$ 400", "40 dollars", "$1.5k". */
function dollarAmounts(text) {
  const out = [];
  for (const m of String(text || '').matchAll(/\$\s?(\d[\d,]*(?:\.\d+)?)\s?(k\b)?|\b(\d[\d,]*(?:\.\d+)?)\s?(?:dollars|usd)\b/gi)) {
    const n = Number(String(m[1] || m[3]).replace(/,/g, '')) * (m[2] ? 1000 : 1);
    if (Number.isFinite(n)) out.push(n);
  }
  return out.sort((a, b) => b - a);
}

/** 'money' | 'below-floor' | null for a text. */
function moneyVerdict(text) {
  if (SUBSCRIPTION_RE.test(text) || NEW_VENDOR_RE.test(text) || RECURRING_PRICE_RE.test(text)) return 'money';
  if (!MONEY_RE.test(text)) return null;
  const amounts = dollarAmounts(text);
  if (amounts.length) return amounts[0] >= SPEND_FLOOR_USD ? 'money' : 'below-floor';
  // Prepaid credits inside a plan already paid for, with no dollar figure: Claude's (spend floor, BRO-8930).
  if (CREDITS_ONLY_RE.test(text)) return 'below-floor';
  return 'money';
}

function normalizeAsk(ask) {
  if (typeof ask === 'string') return { question: ask, why: '', options: [], text: ask };
  const a = ask || {};
  const options = (a.options || []).map((o) => (typeof o === 'string' ? o : [o.key, o.name, o.upside, o.downside].filter(Boolean).join(': ')));
  const text = [a.question, a.why, ...options, a.text].filter(Boolean).join('\n');
  return { question: String(a.question || ''), why: String(a.why || ''), options, text };
}

/**
 * @param {{question?:string, why?:string, options?:Array, text?:string}|string} ask
 *   question + "Why this is your call" + options; `text` is the whole raw block when the caller has it.
 * @returns {{owner:boolean, category:?string, claudeReason:?string, code:?string, explain:?string}}
 *   owner=true: the ask names an owner category (category says which). owner=false: code/explain say why it is
 *   Claude's (or not a question at all).
 */
function checkOwnerAsk(ask, { env = process.env } = {}) {
  if (env.OWNER_ESCALATION_GATE_DISABLED === '1') return { owner: true, category: 'gate-disabled', code: null, explain: null };
  const a = normalizeAsk(ask);
  const qw = `${a.question}\n${a.why}`;
  const declared = DECLARED_RE.exec(a.text);
  if (declared && CATEGORIES.includes(declared[1].toLowerCase())) {
    const cat = declared[1].toLowerCase();
    // A declared money call still has to clear the floor.
    if (cat !== 'money' || moneyVerdict(a.text) !== 'below-floor') return { owner: true, category: cat, code: null, explain: null };
  }
  // Hard owner categories outrank Claude reasons (ship-check BRO-8930): "send this email to subscribers? a worker
  // cannot send it" is an email ask, and a priced plan stays money whatever technical words sit next to it. Softer
  // signals (a bare money word, product, irreversible, public) stay behind the Claude reasons: moving them ahead cut
  // dev recall from 84% to 64%.
  for (const cat of ['email', 'owner-account']) {
    if (OWNER_RES[cat].test(qw)) return { owner: true, category: cat, code: null, explain: null };
  }
  const amounts = dollarAmounts(a.text);
  const hardMoney = SUBSCRIPTION_RE.test(a.text) || NEW_VENDOR_RE.test(a.text) || (amounts[0] || 0) >= SPEND_FLOOR_USD ||
    RECURRING_PRICE_RE.test(a.text);
  if (hardMoney) return { owner: true, category: 'money', code: null, explain: null };
  for (const [code, re, explain] of CLAUDE_REASONS) {
    // "Approve the new layout? It changes how the site looks and needs owner approval (rule 5)": the rule is
    // mentioned, but the ask names a product call, which stays the owner's (ship-check BRO-8930 recheck).
    if (code === 'rule-requires-yes' && OWNER_RES.product.test(qw)) continue;
    if (re.test(qw)) return { owner: false, category: null, code, explain };
  }
  for (const cat of ['public', 'product', 'irreversible']) {
    if (OWNER_RES[cat].test(qw)) return { owner: true, category: cat, code: null, explain: null };
  }
  const money = moneyVerdict(qw) || moneyVerdict(a.text);
  if (money === 'money') return { owner: true, category: 'money', code: null, explain: null };
  if (money === 'below-floor') {
    return { owner: false, category: null, code: 'below-spend-floor',
      explain: `the spend is under the $${SPEND_FLOOR_USD} floor inside a plan already paid for. Decide it and record the spend on the card` };
  }
  // Design (BRO-8930 held-out run 1): block only on positive evidence that the call is Claude's. A question that
  // names no category and gives no Claude reason passes, with a nudge to declare its category. Run 1 refused every
  // uncategorised ask and wrongly blocked 26 of 36 real owner asks, whose Why lines used words no list can foresee.
  return { owner: true, category: 'unstated', code: null, explain: null,
    nudge: 'Name the owner category in the block ("Owner call: money|irreversible|email|public|product|owner-account").' };
}

/**
 * Rules first, then the LLM judge (BRO-8947). Async twin of checkOwnerAsk. An ask that declares its category
 * ("Owner call: money") is trusted without a model call. Everything else the rules let through goes to the judge,
 * which only ever ADDS a not-the-owner's verdict; any judge failure returns the rule verdict (fail open).
 * @returns {Promise<object>} same shape as checkOwnerAsk, plus judge:{label,category,confidence,reason} when it ran.
 */
async function checkOwnerAskJudged(ask, { env = process.env, judge } = {}) {
  const base = checkOwnerAsk(ask, { env });
  if (!base.owner || base.category === 'gate-disabled') return base;
  const a = normalizeAsk(ask);
  const declared = DECLARED_RE.exec(a.text);
  if (declared && CATEGORIES.includes(declared[1].toLowerCase()) && base.category === declared[1].toLowerCase()) return base;
  const judgeFn = judge || require('./owner-escalation-judge.js').judgeOwnerAsk;
  let v = null;
  try { v = await judgeFn(ask, { env }); } catch { v = null; }
  if (!v) return base;
  if (v.label === 'A') return { ...base, judge: v };
  return { owner: false, category: null, code: `llm-judge-${v.label}`, explain: `a reviewer reading docs/owner-escalation.md judged it ${v.label === 'C' ? 'one that should not exist' : "Claude's to decide"}: ${v.reason}`, judge: v };
}

/** The message a refused session reads. Teaches the call instead of only saying no. */
function refusalMessage(verdict, { advisory = true } = {}) {
  const head = advisory ? '[owner-escalation advisory, BRO-8930]' : 'REFUSED (owner-escalation gate, BRO-8930):';
  return `${head} This question is not the owner's to answer: ${verdict.explain} (${verdict.code}). ` +
    'Decide it yourself: pick your recommended option, do it, and record on the card what you chose, why, and how to undo it. ' +
    'Tell the owner the choice in your report; do not ask. ' +
    `Ask the owner only for: money ($${SPEND_FLOOR_USD} or more, or a new or cancelled plan), an irreversible step, an email to a real person, ` +
    'a public post or claim, a product or taste choice, or the owner\'s own accounts or ID. If it really is one of those, ' +
    `add a line "Owner call: <money|irreversible|email|public|product|owner-account>" to the block. Worked examples: ${DOC}.` +
    (advisory ? ' (Advisory: OWNER_ESCALATION_ENFORCE=0 is set.)' : '');
}

// Armed 2026-12-14 after the 7-day advisory recheck (11 live asks, 0 owner asks wrongly flagged). Rollback to
// advisory: OWNER_ESCALATION_ENFORCE=0. Off entirely: OWNER_ESCALATION_GATE_DISABLED=1.
function enforced(env = process.env) { return env.OWNER_ESCALATION_ENFORCE !== '0'; }

/**
 * Convenience for callers holding raw text (a card description, a report, a chat message):
 * checks the first real DECISION NEEDED block, or returns null when there is none.
 */
function checkDecisionText(text, opts = {}) {
  const { parseDecisionDescription } = require('./decision-card-parse.js');
  const parsed = parseDecisionDescription(String(text || ''));
  if (!parsed) return null;
  // The raw text after the marker carries "Owner call:" lines the parser does not keep.
  const at = String(text).search(/DECISION NEEDED/);
  return checkOwnerAsk({ ...parsed, text: at >= 0 ? String(text).slice(at) : '' }, opts);
}

// Park reasons that hand the card to the owner ("owner call: ...", "a person reads it ...").
const OWNER_PARK_RE = /\bowner\b(?!-)|\bthomas\b|\ba person (?:reads|decides|checks)\b|\byour (?:call|answer|yes)\b/i;

/**
 * One call for every entry point (BRO-8930). Checks the first DECISION NEEDED block in `text`, or, when
 * there is none and `parkReason` hands the card to the owner, the park reason as the question.
 * @returns {{verdict:?object, refuse:boolean, message:?string}} refuse is true unless
 *   OWNER_ESCALATION_ENFORCE=0, which makes message the advisory the caller prints.
 */
function gateText(text, opts = {}) {
  // Fail open: a gate bug must never stop a card, a report, a Stop hook or an email (ship-check BRO-8930).
  try { return gateTextUnsafe(text, opts); } catch (e) {
    return { verdict: null, refuse: false, message: `[owner-escalation] gate error, passed: ${e && e.message}` };
  }
}

function gateTextUnsafe(text, { env = process.env, parkReason = '', source = '', log = defaultLog } = {}) {
  let verdict = checkDecisionText(text, { env });
  if (!verdict && parkReason && OWNER_PARK_RE.test(parkReason)) verdict = checkOwnerAsk({ question: String(parkReason) }, { env });
  if (!verdict || verdict.owner) return { verdict, refuse: false, message: null };
  const enf = enforced(env);
  const message = refusalMessage(verdict, { advisory: !enf });
  try { log(`${new Date().toISOString()}\t${source || '-'}\t${verdict.code}\t${enf ? 'refused' : 'advisory'}\n`); } catch { /* best effort */ }
  return { verdict, refuse: enf, message };
}

/**
 * BRO-9896: gateText plus the two-model judge, for the moment a session WRITES a new ask. The rules alone let
 * BRO-9641 through ("it changes the automation that runs paid scoring jobs" read as a money call), so a technical
 * question reached the owner's digest. The session reads the refusal and either decides, or adds an
 * "Owner call: <category>" line, which is trusted without a model call. Visual approvals are always the owner's.
 * Same shape as gateText; any judge failure passes the ask (fail open).
 */
async function gateTextJudged(text, { env = process.env, judge, source = '', log = defaultLog, ...rest } = {}) {
  const base = gateText(text, { env, source, log, ...rest });
  if (base.refuse || !base.verdict || !base.verdict.owner) return base;
  try {
    if (require('../../src/lib/owner-decision-link.js').parseVisualApproval(String(text || ''))) return base;
    const parsed = require('./decision-card-parse.js').parseDecisionDescription(String(text || ''));
    if (!parsed) return base;
    const at = String(text).search(/DECISION NEEDED/i);
    const verdict = await checkOwnerAskJudged({ ...parsed, text: String(text).slice(Math.max(0, at)) }, { env, judge });
    if (verdict.owner) return base;
    const enf = enforced(env);
    try { log(`${new Date().toISOString()}\t${source || '-'}\t${verdict.code}\t${enf ? 'refused' : 'advisory'}\n`); } catch { /* best effort */ }
    return { verdict, refuse: enf, message: refusalMessage(verdict, { advisory: !enf }) };
  } catch { return base; }
}

function defaultLog(line) {
  const fs = require('fs');
  const path = require('path');
  // OWNER_ESCALATION_LOG_FILE: tests point this at a temp file so their refusals never read as live evidence.
  const file = process.env.OWNER_ESCALATION_LOG_FILE || path.join(__dirname, '../../.cache/owner-escalation-advisory.log');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, line);
}

module.exports = { RECURRING_PRICE_RE, checkOwnerAskJudged, gateText, gateTextJudged, OWNER_PARK_RE, checkOwnerAsk, checkDecisionText, refusalMessage, enforced, moneyVerdict, dollarAmounts, SPEND_FLOOR_USD, CATEGORIES, CLAUDE_REASONS };
