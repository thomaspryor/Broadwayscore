'use strict';
/**
 * waiting-on-owner.js (BRO-10468): everything that waits on Tom, in one count.
 *
 * The morning digest said "Nothing needs your attention" and "Waiting on you: Nothing" while the same email listed a reply
 * draft for him to send and a question to him had been open in the project chat for seven hours. Its headline, its tile and its
 * subject counted Linear cards only. They now count Linear decisions, unanswered mail, reply drafts and project-chat questions.
 *
 * GitHub cannot read the project chat, so a scheduled task that can (7:19 AM ET) lists the open questions and saves them with
 * scripts/write-project-asks.js to one private Linear document; the digest reads it. Without a list from today the digest says the
 * chat was not checked, and never "nothing needs you". The same goes for mail when the night's inbox check is missing or old.
 *
 * Node built-ins only (the morning digest workflow skips npm ci).
 */
const DOC_TITLE = 'Project chat: questions waiting on Tom (written daily, read by the morning digest)';
const FENCE = /```json\n([\s\S]*?)\n```/;
const MAX_ASKS = 40;
const INBOX_FRESH_MS = 36 * 3600e3; // the inbox section itself stops showing older findings
const etDay = (d) => new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const cardId = (s) => (/\bBRO-\d+\b/i.exec(String(s || '')) || [''])[0].toUpperCase();

/** The saved list from raw rows [{text, url, since?, card?}]. Throws on a row Tom could not act on. PURE. */
function buildProjectAsks(rows, now = new Date()) {
  if (!Array.isArray(rows)) throw new Error('expected a JSON array of { text, url }');
  if (rows.length > MAX_ASKS) throw new Error(`${rows.length} asks is more than ${MAX_ASKS}: list only threads waiting on Tom`);
  return {
    v: 1,
    at: now.toISOString(),
    asks: rows.map((r, i) => {
      const text = String((r && r.text) || '').replace(/\bBRO-\d+\b/g, '').replace(/\s*[—–]\s*/g, ', ').replace(/\s+/g, ' ').trim().slice(0, 200);
      const url = String((r && r.url) || '');
      if (text.length < 8) throw new Error(`ask ${i + 1} has no text`);
      if (!/^https:\/\/claude\.ai\/[^\s"<>]+$/.test(url)) throw new Error(`ask ${i + 1} needs its https://claude.ai/ thread link`);
      return { text, url, ...(Number.isFinite(Date.parse(r.since)) ? { since: new Date(r.since).toISOString() } : {}), ...(cardId(r.card) ? { card: cardId(r.card) } : {}) };
    }),
  };
}

function toDocContent(data) {
  return ['Written by scripts/write-project-asks.js; the morning digest reads it (BRO-10468). Do not edit by hand.', '', '```json', JSON.stringify(data, null, 1), '```'].join('\n');
}

/** PURE. null when the document holds no readable list. */
function fromDocContent(content) {
  try {
    const o = JSON.parse((FENCE.exec(String(content || '')) || [])[1]);
    return o && o.v === 1 && Number.isFinite(Date.parse(o.at)) && Array.isArray(o.asks) && o.asks.every((a) => a && typeof a.text === 'string' && typeof a.url === 'string') ? o : null;
  } catch { return null; }
}

async function findDoc(graphql) {
  const d = await graphql('query($title: String!) { documents(first: 5, filter: { title: { eq: $title } }) { nodes { id content updatedAt } } }', { title: DOC_TITLE });
  const nodes = (d && d.documents && d.documents.nodes) || [];
  return nodes.slice().sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))[0] || null;
}

async function writeProjectAsks(data, { graphql, getTeam }) {
  const content = toDocContent(data);
  const doc = await findDoc(graphql);
  const r = doc
    ? await graphql('mutation($id: String!, $input: DocumentUpdateInput!) { documentUpdate(id: $id, input: $input) { success } }', { id: doc.id, input: { content } })
    : await graphql('mutation($input: DocumentCreateInput!) { documentCreate(input: $input) { success } }', { input: { title: DOC_TITLE, teamId: (await getTeam()).id, content } });
  const done = r && (r.documentUpdate || r.documentCreate);
  if (!done || !done.success) throw new Error('Linear did not save the list');
}

/** The saved list, or null when there is none yet. Throws when Linear can't be read. */
async function readProjectAsks({ graphql }) {
  const doc = await findDoc(graphql);
  return doc ? fromDocContent(doc.content) : null;
}

/**
 * What waits on Tom outside the Linear decision lists. PURE.
 * inboxCheck: readHandoff()'s result; projectAsks: readProjectAsks()'s (undefined = not fetched, as in tests: nothing is said);
 * shownItems: the decision rows already in the email, so an ask that is also a listed card counts once.
 * @returns {{count:number, lines:{text:string, url?:string}[], chatUnchecked:boolean, mailUnchecked:boolean, unchecked:string}} unchecked: what nobody looked at, for short lines
 */
function otherWaiting({ inboxCheck = null, projectAsks, shownItems = [], now = new Date() } = {}) {
  const lines = [];
  let count = 0;
  const mailFresh = !!inboxCheck && now.getTime() - Date.parse(inboxCheck.at) <= INBOX_FRESH_MS;
  if (mailFresh) {
    const mail = (inboxCheck.waiting || []).length;
    const drafts = (inboxCheck.drafts || []).length;
    if (mail) lines.push({ text: `${plural(mail, 'email')} waiting for your reply (under Inbox check below)` });
    if (drafts) lines.push({ text: `${plural(drafts, 'reply draft')} to read and send (under Inbox check below)` });
    count += mail + drafts;
  }
  const at = projectAsks ? Date.parse(projectAsks.at) : NaN;
  const fresh = Number.isFinite(at) && etDay(new Date(at)) === etDay(now);
  if (fresh) {
    const shown = new Set(shownItems.map((i) => cardId(`${(i && i.title) || ''} ${(i && i.url) || ''}`)).filter(Boolean));
    for (const a of projectAsks.asks) {
      if (a.card && shown.has(a.card)) continue;
      lines.push({ text: a.text, url: a.url });
      count++;
    }
  }
  const live = projectAsks !== undefined;
  const chatUnchecked = live && !fresh;
  const mailUnchecked = live && (!mailFresh || inboxCheck.inboxChecked === false);
  return { count, lines, chatUnchecked, mailUnchecked, unchecked: [mailUnchecked && 'mail', chatUnchecked && 'project chat'].filter(Boolean).join(' and ') };
}

/** "Your mail wasn't checked this morning." '' when everything was. PURE. */
function uncheckedLine(other) {
  const what = [other && other.mailUnchecked && 'your mail', other && other.chatUnchecked && 'questions asked in the project chat'].filter(Boolean).join(' and ');
  return what ? `${what[0].toUpperCase()}${what.slice(1)} ${what === 'your mail' ? "wasn't" : "weren't"} checked this morning.` : '';
}

/** The list under the headline. '' when nothing is waiting. PURE. */
function renderOtherWaiting(other, esc) {
  if (!other || !other.count) return '';
  return `<ul style="font-size:14px;color:#333;margin:0 0 10px;padding-left:18px;">${other.lines
    .map((l) => `<li style="margin:0 0 5px;">${l.url ? `<a href="${esc(l.url)}" style="color:#1d4ed8;">${esc(l.text)}</a>` : esc(l.text)}</li>`).join('')}</ul>`;
}

module.exports = { DOC_TITLE, buildProjectAsks, toDocContent, fromDocContent, writeProjectAsks, readProjectAsks, otherWaiting, renderOtherWaiting, uncheckedLine };
