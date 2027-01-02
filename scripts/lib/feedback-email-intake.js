/**
 * Reader mail as feedback (BRO-10282).
 *
 * The feedback system only ever read the form. A reader who answered one of our
 * emails, or wrote to hi@ or updates@, reached the owner's inbox and nothing
 * else: no issue, no worker, no drafted reply. Three of four messages sent on
 * 2026-12-29 went that way.
 *
 * This turns such mail into the same submission shape the form gives, so
 * everything after it (sorting, routing, the private reader store, one reply per
 * reader) is unchanged. A submission is keyed by its time, as form ones are.
 *
 * Read: mail to our reader inboxes, and mail sent straight to the owner by the
 * weekly-sheet volunteer (someone who has used the form before AND was sent the
 * sheet). Nobody else's mail to the owner is opened.
 */
'use strict';

const { accessToken, isPlainAddress, READER_INBOXES, MESSAGES_URL, THREADS_URL } = require('./gmail-draft.js');

const PROFILE_URL = 'https://gmail.googleapis.com/gmail/v1/users/me/profile';
const TIMEOUT_MS = 20000;
const MAX_MESSAGES = 50;
const MAX_PAGES = 6;
const MAX_CHARS = 6000;
// Mail from before this was answered by hand when the intake was built.
const START_ISO = '2026-12-29T22:00:00Z';
const VOLUNTEER_SHEET_ID = '1GGzHoAMALPVOF1bM_SZIf9zq0gOhqFNwaE7jyJ8ay7I';
const OUR_DOMAIN_RE = /@(?:[\w-]+\.)*broadwayscorecard\.com$/i;
const ROBOT_RE = /(?:^|[._+-])(?:mailer-daemon|postmaster|no-?reply|do-?not-?reply|bounces?|notifications?|notify|alerts?|newsletters?|marketing)(?:[._+-]|@)|@(?:[\w-]+\.)*formspree\.io$/i;

const headersOf = (m) => new Map((((m && m.payload) || {}).headers || []).map((h) => [String(h.name).toLowerCase(), String(h.value || '')]));

/** { name, email } from a From header, email null when it is not one plain address. */
function parseFrom(value) {
  const v = String(value || '').trim();
  const m = /^(.*)<([^<>]+)>\s*$/.exec(v);
  const email = (m ? m[2] : v).trim().toLowerCase();
  const name = m ? m[1].trim().replace(/^"|"$/g, '').trim() : '';
  return { name: name && !name.includes('@') ? name : null, email: isPlainAddress(email) ? email : null };
}

function plainText(payload) {
  const found = { plain: [], html: [], files: 0 };
  (function walk(p) {
    if (!p) return;
    if (p.filename) { found.files++; return; }
    const data = p.body && p.body.data ? Buffer.from(p.body.data, 'base64url').toString('utf8') : '';
    if (p.mimeType === 'text/plain' && data) found.plain.push(data);
    if (p.mimeType === 'text/html' && data) found.html.push(data);
    (p.parts || []).forEach(walk);
  })(payload);
  const text = found.plain.join('\n').trim() || found.html.join('\n')
    .replace(/<(style|script|head)\b[\s\S]*?<\/\1>/gi, '')
    .replace(/<blockquote\b[\s\S]*<\/blockquote>/gi, '')
    .replace(/<(?:br|\/p|\/div|\/li)\b[^>]*>/gi, '\n').replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&#39;|&rsquo;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  return { text: text.replace(/\r\n/g, '\n'), files: found.files };
}

const FOOTER_RE = /(?:^|\n)[ \t]*(?:Sent from (?=[^\n]*\b(?:i?phone|ipad|ios|android|mobile|cell|device|tablet|galaxy|samsung|pixel|outlook|yahoo|aol|mail|gmail|proton|mac|macbook|windows|blackberry|huawei|xiaomi|app)\b)[^\n:;,.!?]{2,60}|Get Outlook for \w+)[ \t]*$/i;

/** What the reader typed, without the mail they were answering. */
function ownWords(text) {
  let t = String(text || '');
  const cuts = [
    /^[ \t]*On\s[^\n]{5,200}(?:\n[^\n]{0,200}){0,2}\bwrote:[ \t]*$/m,
    /^[ \t]*-{2,}\s*(?:Original Message|Forwarded message)\s*-{2,}/mi,
    /^[ \t]*From:[^\n]+\n[ \t]*(?:Sent|Date|To):/mi,
    /^[ \t]*_{8,}[ \t]*$/m,
    /^[ \t]*>/m,
  ];
  for (const re of cuts) { const m = re.exec(t); if (m) t = t.slice(0, m.index); }
  t = t.replace(/\uFFFC|\u200B|\uFEFF/g, '').trimEnd();
  // A mail app's own last line. Only at the end, and only when it names a device or app, so "Sent from the box office: ..." stays.
  while (FOOTER_RE.test(t)) t = t.replace(FOOTER_RE, '').trimEnd();
  return t.replace(/\n{3,}/g, '\n\n').trim();
}

const CLOSING_RE = /^(?:(?:many |with |kind |best |warm |all |the |my )*(?:thanks|thank you|thx|cheers|best|regards|wishes|sincerely|yours|love|warmly|cordially|respectfully|gratefully)(?: (?:so much|again|a lot|very much|in advance|and regards|regards|wishes|truly|sincerely))*)[,.!\s-]*$/i;
const NAME_RE = "\\p{Lu}[\\p{L}'\u2019-]+(?: \\p{Lu}(?:[\\p{L}'\u2019-]+|\\.?))?";
// Capitalised last words that are not the writer. "Tom" is who they are writing to.
const NOT_A_SIGNATURE = new Set('tom me bravo brava kudos hugs congrats congratulations wow amen yes no ok okay hooray amazing awesome great brilliant fantastic perfect wonderful broadway london enjoy please hello hi bye goodbye ps happy merry'.split(' '));

/**
 * The name a reader signed an email with, or null. A mail account can carry a
 * legal name nobody uses (BRO-10558: the reply greeted the account, not the
 * person). Counts after a closing ("Thanks,"). After a plain sentence, or glued
 * to its end as some mail apps leave it ("...a great show.Sam"), the last word
 * could be anything, a show say, so it must also be a known first name. Two
 * words count only when one of them is in the account's own name.
 */
function signedName(words, { givenNames = null, accountName = null } = {}) {
  const lines = String(words || '').split('\n').map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return null;
  const last = lines[lines.length - 1].replace(/^[-\u2013\u2014~*\s]+/, '');
  const before = lines[lines.length - 2] || '';
  const whole = new RegExp(`^(${NAME_RE}),?$`, 'u').exec(last);
  const closed = Boolean(whole) && CLOSING_RE.test(before);
  const glued = new RegExp(`[.!?)](${NAME_RE})$`, 'u').exec(last);
  const name = closed || (whole && /[.!?)]$/.test(before)) ? whole[1] : glued && glued[1];
  if (!name || CLOSING_RE.test(name)) return null;
  const parts = name.toLowerCase().split(' ');
  if (NOT_A_SIGNATURE.has(parts[0])) return null;
  if (parts.length > 1 && !String(accountName || '').toLowerCase().split(/[\s,]+/).some((w) => w.length > 1 && parts.includes(w))) return null;
  return closed || (givenNames && givenNames.has(parts[0])) ? name : null;
}

const titleKey = (t) => String(t || '').toLowerCase().replace(/[^\p{L}\p{N} ]/gu, '').replace(/^(?:the|a|an) /, '').trim();

/** First names worn by three or more people in our show credits, less any that is also a show's title. */
function givenNamesFrom(shows) {
  const people = new Map();
  for (const s of shows || []) for (const p of [...((s && s.cast) || []), ...((s && s.creativeTeam) || [])]) {
    const full = String((p && p.name) || '').trim();
    const first = full.split(/\s+/)[0].toLowerCase();
    if (!/\s/.test(full) || !/^\p{L}{2,}$/u.test(first)) continue;
    if (!people.has(first)) people.set(first, new Set());
    people.get(first).add(full.toLowerCase());
  }
  const titles = new Set((shows || []).map((s) => titleKey(s && s.title)));
  return new Set([...people].filter(([n, who]) => who.size >= 3 && !titles.has(n)).map(([n]) => n));
}

/** Why a message is not a person writing to us, or null when it is. */
function reasonToSkip(msg, { startIso = START_ISO } = {}) {
  const labels = msg.labelIds || [];
  if (['SENT', 'DRAFT', 'SPAM', 'TRASH'].some((l) => labels.includes(l))) return 'ours or binned';
  if (Number(msg.internalDate || 0) < Date.parse(startIso)) return 'before the intake started';
  const h = headersOf(msg);
  const { email } = parseFrom(h.get('from'));
  if (!email) return 'no plain sender';
  if (OUR_DOMAIN_RE.test(email)) return 'our own mail';
  if (ROBOT_RE.test(email)) return 'automatic sender';
  if (h.has('auto-submitted') && !/^no\b/i.test(h.get('auto-submitted'))) return 'automatic reply';
  if (h.has('x-autoreply') || h.has('x-autorespond') || /bulk|list|junk|auto_reply/i.test(h.get('precedence') || '')) return 'automatic reply';
  if (h.has('list-unsubscribe') || h.has('list-id')) return 'mailing list';
  return null;
}

/** One form-shaped submission from a full Gmail message. null when nothing is left once the quoted mail is gone. */
function toSubmission(msg, { followUp = false, givenNames = null } = {}) {
  const h = headersOf(msg);
  const { name, email } = parseFrom(h.get('from'));
  const { text, files } = plainText(msg.payload);
  const words = ownWords(text);
  const subject = (h.get('subject') || '').trim();
  if (!words && !files) return null;
  const body = [
    subject && !/^re:/i.test(subject) ? `Subject: ${subject}` : null,
    words.slice(0, MAX_CHARS),
    files ? `(${files} file${files === 1 ? '' : 's'} attached; ${files === 1 ? 'it is' : 'they are'} in the owner's Gmail)` : null,
  ].filter(Boolean).join('\n\n');
  return { _date: new Date(Number(msg.internalDate)).toISOString(), name: signedName(words, { givenNames, accountName: name }) || name, accountName: name, email, message: body, category: null, show: null, _isSpam: false, _byEmail: true, _followUp: followUp };
}

/**
 * @param {{knownReaders?: string[], processedIds?: string[], env?: object, fetchImpl?: Function, startIso?: string, givenNames?: Set<string>}} p
 * @returns {Promise<{submissions: object[], log: string[]}>} never throws; the log names nobody
 */
async function fetchEmailedFeedback({ knownReaders = [], processedIds = [], env = process.env, fetchImpl = fetch, startIso = START_ISO, givenNames = null } = {}) {
  const log = [];
  if (env.FEEDBACK_EMAIL_INTAKE_DISABLED === '1') return { submissions: [], log: ['emailed feedback: switched off'] };
  try {
    const auth = await accessToken(env, fetchImpl);
    if (!auth.token) return { submissions: [], log: [`::warning::emailed feedback not read: ${auth.reason}`] };
    const get = async (url) => {
      const r = await fetchImpl(url, { headers: { Authorization: `Bearer ${auth.token}` }, signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (!r.ok) throw new Error(`Gmail ${r.status}`);
      return r.json();
    };
    const list = async (q, max = MAX_MESSAGES) => {
      const out = [];
      let page = '';
      // Lists and robots are only weeded out after listing, so one page could push a reader's mail out of sight.
      for (let i = 0; i < MAX_PAGES; i++) {
        const r = await get(`${MESSAGES_URL}?maxResults=${max}&q=${encodeURIComponent(q)}${page ? `&pageToken=${encodeURIComponent(page)}` : ''}`);
        out.push(...(r.messages || []));
        page = max === 1 ? '' : r.nextPageToken || '';
        if (!page) return out;
      }
      log.push(`::warning::emailed feedback: more than ${out.length} messages this week; the oldest were not read`);
      return out;
    };

    const inboxes = READER_INBOXES.flatMap((a) => [`to:${a}`, `cc:${a}`, `deliveredto:${a}`]).join(' ');
    const found = new Map((await list(`{${inboxes}} -in:sent -from:formspree.io newer_than:7d`)).map((m) => [m.id, m]));

    const readers = [...new Set(knownReaders.map((e) => String(e || '').trim().toLowerCase()).filter(isPlainAddress))];
    if (readers.length) {
      const owner = (await get(PROFILE_URL)).emailAddress;
      const isVolunteer = new Map();
      for (let i = 0; i < readers.length; i += 40) {
        for (const m of await list(`{${readers.slice(i, i + 40).map((e) => `from:${e}`).join(' ')}} to:${owner} -in:sent newer_than:7d`)) {
          if (found.has(m.id)) continue;
          const meta = await get(`${MESSAGES_URL}/${encodeURIComponent(m.id)}?format=metadata&metadataHeaders=From`);
          const { email } = parseFrom(headersOf(meta).get('from'));
          if (!email) continue;
          if (!isVolunteer.has(email)) isVolunteer.set(email, (await list(`in:sent to:${email} "${VOLUNTEER_SHEET_ID}"`, 1)).length > 0);
          if (isVolunteer.get(email)) found.set(m.id, m);
        }
      }
    }

    const done = new Set(processedIds);
    const submissions = [];
    const skipped = {};
    const skip = (why) => { skipped[why] = (skipped[why] || 0) + 1; };
    for (const { id } of found.values()) try {
      const msg = await get(`${MESSAGES_URL}/${encodeURIComponent(id)}?format=full`);
      const why = reasonToSkip(msg, { startIso });
      if (why) { skip(why); continue; }
      if (done.has(new Date(Number(msg.internalDate)).toISOString())) { skip('already handled'); continue; }
      const thread = await get(`${THREADS_URL}/${encodeURIComponent(msg.threadId)}?format=minimal`);
      const sent = (thread.messages || []).filter((m) => (m.labelIds || []).includes('SENT')).map((m) => Number(m.internalDate));
      if (sent.some((t) => t > Number(msg.internalDate))) { skip('the owner already answered'); continue; }
      const sub = toSubmission(msg, { followUp: sent.length > 0, givenNames });
      if (sub) submissions.push(sub); else skip('empty');
    } catch (err) { skip(`could not be read (${err.message}), tried again next run`); }
    log.push(`emailed feedback: ${submissions.length} new${Object.keys(skipped).length ? `; skipped ${Object.entries(skipped).map(([k, n]) => `${n} ${k}`).join(', ')}` : ''}`);
    return { submissions, log };
  } catch (err) {
    return { submissions: [], log: [...log, `::warning::emailed feedback not read this run (${err.message}); the next run tries again`] };
  }
}

module.exports = { fetchEmailedFeedback, toSubmission, signedName, givenNamesFrom, ownWords, reasonToSkip, parseFrom, START_ISO };
