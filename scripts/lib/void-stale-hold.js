'use strict';
/**
 * void-stale-hold.js (BRO-8863): settle a Void on an OLD visual hold without deepening a shallow clone by date.
 *
 * record-owner-answer.js deepened main with --shallow-since=<ask - 6h>. Main takes ~1,400 commits a day, so a hold
 * asked days ago meant a 25+ minute fetch. For an ask older than STALE_ASK_SEC this asks GitHub instead:
 * compare/main...<hold> lists the hold's own change (files from the merge base to the hold); the hold counts as
 * settled only when main is a superset (ahead_by 0) or main already holds every one of those files exactly as the
 * hold has them. Any API failure or a truncated file list throws, so the Void is refused (fails closed, BRO-8462).
 */
const { REPO } = require('./visual-approval.js');

const STALE_ASK_SEC = 2 * 86400;
const COMPARE_FILES_CAP = 300; // GitHub returns at most 300 files per compare; more means the list was cut.

/** Pure: is an ask made at sinceSec old enough that a by-date deepen of main is too slow? */
function isStaleAsk(sinceSec, nowSec = Math.floor(Date.now() / 1000)) {
  return Number.isFinite(sinceSec) && nowSec - sinceSec > STALE_ASK_SEC;
}

/**
 * Pure: the paths main must hold, from a compare/main...<hold> payload.
 * Returns { settled: true } when nothing to check, else { want: [{ path, blob|null }] } (null = must be absent on main).
 */
function compareExpectations(compare) {
  if (!compare || typeof compare !== 'object' || !Number.isFinite(compare.ahead_by)) throw new Error('GitHub compare returned no usable answer');
  if (compare.ahead_by === 0) return { settled: true };
  const files = Array.isArray(compare.files) ? compare.files : null;
  if (!files) throw new Error('GitHub compare returned no file list');
  if (files.length >= COMPARE_FILES_CAP) throw new Error(`GitHub compare lists ${files.length} files (the cap), so the hold cannot be checked`);
  if (!files.length) return { settled: true };
  const want = [];
  for (const f of files) {
    if (!f || typeof f.filename !== 'string') throw new Error('GitHub compare returned a file without a name');
    if (f.status === 'removed') { want.push({ path: f.filename, blob: null }); continue; }
    if (!/^[0-9a-f]{40}$/.test(String(f.sha || ''))) throw new Error(`GitHub compare gave no blob for ${f.filename}`);
    want.push({ path: f.filename, blob: f.sha });
    if (f.status === 'renamed' && f.previous_filename) want.push({ path: f.previous_filename, blob: null });
  }
  return { want };
}

/** Pure: does main (path -> blob sha, from `git ls-tree`) hold every expected file exactly? */
function mainMatches(want, mainBlobs) {
  return want.every(({ path, blob }) => (blob === null ? !mainBlobs.has(path) : mainBlobs.get(path) === blob));
}

/** Parse `git ls-tree -z <ref> -- paths` output into a Map(path -> blob sha). */
function parseLsTree(out) {
  const m = new Map();
  for (const rec of String(out || '').split('\0')) {
    const tab = rec.indexOf('\t');
    if (tab < 0) continue;
    const [, type, sha] = rec.slice(0, tab).split(' ');
    if (type === 'blob') m.set(rec.slice(tab + 1), sha);
  }
  return m;
}

/** Default GitHub reader: GET a REST path, parsed JSON. Throws on any failure. */
async function githubApi(apiPath) {
  const { fetchGitHubJSON } = require('./gh-api-client.js');
  return fetchGitHubJSON(`https://api.github.com/${apiPath}`, { caller: 'record-owner-answer', timeoutMs: 30000 });
}

/**
 * Is an old hold settled? compare via GitHub, then read main's blobs for those paths from a depth-1 fetch of main.
 * deps: { githubApi(path) -> json, netGit(args) -> Promise<string> (bounded fetch), git(args) -> string }.
 */
async function staleHoldSettled(hold, { githubApi: api = githubApi, netGit, git }) {
  const compare = await api(`repos/${REPO}/compare/main...${hold}`);
  const exp = compareExpectations(compare);
  if (exp.settled) return true;
  // The tip tree of main is all this needs: depth 1, never a by-date deepen.
  // depth1-fetch-ok: only reached on an ALREADY-shallow CI checkout (record-owner-answer: old && shallow), never a complete clone (BRO-7789, BRO-8968)
  await netGit(['fetch', '--quiet', '--no-tags', '--depth=1', 'origin', '+refs/heads/main:refs/remotes/void-check/main']);
  const mainBlobs = parseLsTree(git(['--literal-pathspecs', 'ls-tree', '-z', 'refs/remotes/void-check/main', '--', ...exp.want.map((w) => w.path)]));
  return mainMatches(exp.want, mainBlobs);
}

/**
 * BRO-9473: approve on a hold forked before the shallow window (no merge base with the deepened main). GitHub compare names
 * the merge base; fetched at depth 1, base..hold is a two-tree diff that needs no shared history. The hold counts as settled
 * (already on main) only when that diff IS the card's signed patch AND compare says main holds it; otherwise false (fails
 * closed, never a wrong true that would drop the owner's yes). deps: { githubApi, netGit, git, patchIdOfDiff }.
 */
async function approveHoldNoBase(hold, signedPatch, { githubApi: api = githubApi, netGit, git, patchIdOfDiff }) {
  if (!signedPatch) return false;
  // BRO-10105: pin the fetched tip, so a hold moved between the fetch and the compare cannot mix two changes.
  const tip = String(git(['rev-parse', `origin/${hold}`]) || '').trim();
  const pinned = /^[0-9a-f]{40}$/.test(tip) ? tip : null;
  const compare = await api(`repos/${REPO}/compare/main...${pinned || hold}`);
  const base = compare && compare.merge_base_commit && compare.merge_base_commit.sha;
  if (!/^[0-9a-f]{40}$/.test(String(base || ''))) throw new Error('GitHub compare gave no merge base for the hold');
  let id;
  try {
    // depth1-fetch-ok: only reached on an ALREADY-shallow CI checkout (record-owner-answer: old && shallow), never a complete clone (BRO-7789, BRO-8968)
    await netGit(['fetch', '--quiet', '--no-tags', '--depth=1', 'origin', `+${base}:refs/remotes/void-check/base`]);
    id = patchIdOfDiff(git(['diff', '--binary', 'refs/remotes/void-check/base', pinned || `origin/${hold}`]));
  } catch (e) { return false; } // unreadable merge base: not provably settled, never a wrong true
  if (!id || id !== signedPatch) return false;
  return staleHoldSettled(hold, { githubApi: async () => compare, netGit, git });
}

/** Old ask, hold gone, owner said yes: is a commit naming the card on main since the ask? GitHub search, not a deepen. */
async function cardOnMainSince(issueId, sinceSec, { githubApi: api = githubApi } = {}) {
  const id = String(issueId || '').replace(/[^A-Za-z0-9-]/g, '');
  const day = new Date(sinceSec * 1000).toISOString().slice(0, 19) + 'Z';
  const res = await api(`search/commits?q=${encodeURIComponent(`repo:${REPO} ${id} committer-date:>=${day}`)}&per_page=100`);
  if (!res || !Array.isArray(res.items)) throw new Error('GitHub commit search returned no usable answer');
  const named = new RegExp(`\\b${id}(?![0-9])`, 'i');
  // A revert naming the card is not proof it shipped (the local landedSameChange proof skips them the same way).
  return res.items.some((it) => { const msg = String(it && it.commit && it.commit.message || ''); return named.test(msg) && !/^revert\b/i.test(msg) && !/This reverts commit/i.test(msg); });
}

module.exports = { STALE_ASK_SEC, COMPARE_FILES_CAP, isStaleAsk, compareExpectations, mainMatches, parseLsTree, githubApi, staleHoldSettled, approveHoldNoBase, cardOnMainSince };
