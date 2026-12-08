#!/usr/bin/env node
/**
 * Demo pin (BRO-8970).
 *
 * When someone deploys a non-main ref to demo.broadwayscorecard.com on purpose
 * (vercel-demo.yml workflow_dispatch), the automatic triggers (schedule, push
 * to main) must not overwrite it until it is released or expires.
 *
 * State lives in pin.json on the orphan branch `demo-pin` (no new secret: the
 * job's GITHUB_TOKEN pushes it). Shape: { ref, sha, expires, pinnedAt, runUrl }.
 *
 * Pure decision: decide({event, ref, release, pinHours, pin, now}) -> {
 *   skip,        // true: do not build or alias (auto run blocked by a live pin)
 *   effectiveRef,// ref to deploy
 *   pinAction,   // 'none' | 'set' | 'clear'
 *   newPin,      // pin object to write when pinAction === 'set'
 *   reason, summary }
 *
 * CLI (used by the workflows; run from a checkout that has git credentials):
 *   node demo-pin.js read                 -> prints pin JSON or {} (fetches branch)
 *   node demo-pin.js decide               -> reads env, prints key=value lines
 *   node demo-pin.js write '<json>'       -> commits pin.json to branch demo-pin
 *   node demo-pin.js clear                -> writes an empty pin ({})
 *   node demo-pin.js active-ref           -> prints pinned ref if live, else main
 */
'use strict';

const { execFileSync } = require('child_process');

const BRANCH = 'demo-pin';
const FILE = 'pin.json';
const DEFAULT_HOURS = 48;
const MAX_HOURS = 24 * 14;

function isLive(pin, now) {
  if (!pin || !pin.ref || !pin.expires) return false;
  const exp = Date.parse(pin.expires);
  return Number.isFinite(exp) && exp > now;
}

function parseHours(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_HOURS;
  return Math.min(n, MAX_HOURS);
}

function decide({ event, ref, release, pinHours, pin, now, sha, runUrl }) {
  const t = now == null ? Date.now() : now;
  const dispatch = event === 'workflow_dispatch';
  const wantRelease = release === true || release === 'true';
  const live = isLive(pin, t);

  if (dispatch) {
    const target = wantRelease || !ref || ref === 'null' ? 'main' : ref;
    if (target === 'main') {
      return {
        skip: false, effectiveRef: 'main', pinAction: 'clear', newPin: null,
        reason: wantRelease ? 'release_pin requested' : 'dispatch of main releases any pin',
        summary: live ? `Pin released (was ${pin.ref}, expired ${pin.expires}); deploying main.` : 'No live pin; deploying main.',
      };
    }
    const hours = parseHours(pinHours);
    const newPin = {
      ref: target, sha: sha || null,
      expires: new Date(t + hours * 3600 * 1000).toISOString(),
      pinnedAt: new Date(t).toISOString(), runUrl: runUrl || null,
    };
    return {
      skip: false, effectiveRef: target, pinAction: 'set', newPin,
      reason: `dispatch of ${target} pins demo for ${hours}h`,
      summary: `Demo pinned to ${target} until ${newPin.expires}. Automatic deploys will skip until then.`,
    };
  }

  // Automatic trigger (schedule, push to main, anything else non-dispatch).
  if (live && pin.ref !== 'main') {
    return {
      skip: true, effectiveRef: 'main', pinAction: 'none', newPin: null,
      reason: `demo pinned to ${pin.ref} until ${pin.expires}`,
      summary: `Skipped: demo is pinned to ${pin.ref} until ${pin.expires}. Release by dispatching with release_pin=true or ref=main.`,
    };
  }
  return {
    skip: false, effectiveRef: 'main', pinAction: 'none', newPin: null,
    reason: pin && pin.ref ? `pin to ${pin.ref} expired ${pin.expires}` : 'no pin',
    summary: pin && pin.ref ? `Pin to ${pin.ref} expired ${pin.expires}; deploying main.` : 'No pin; deploying main.',
  };
}

// ---- git storage (plumbing only; never touches the working tree) ----

function git(args, opts = {}) {
  return execFileSync('git', args, { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], ...opts }).trim();
}

function fetchBranch() {
  try {
    git(['fetch', '--depth=1', 'origin', `+refs/heads/${BRANCH}:refs/remotes/origin/${BRANCH}`]);
    return true;
  } catch (e) {
    return false; // branch does not exist yet
  }
}

function readPin() {
  if (!fetchBranch()) return {};
  try {
    const raw = git(['show', `refs/remotes/origin/${BRANCH}:${FILE}`]);
    const pin = JSON.parse(raw || '{}');
    return pin && typeof pin === 'object' ? pin : {};
  } catch (e) {
    return {};
  }
}

function writePin(pin, attempts = 4) {
  const body = JSON.stringify(pin || {}, null, 2) + '\n';
  for (let i = 1; i <= attempts; i++) {
    const hadBranch = fetchBranch();
    const blob = git(['hash-object', '-w', '--stdin'], { input: body });
    const tree = git(['mktree'], { input: `100644 blob ${blob}\t${FILE}\n` });
    const msg = pin && pin.ref ? `demo-pin: ${pin.ref} until ${pin.expires}` : 'demo-pin: released';
    const commitArgs = ['-c', 'user.name=github-actions[bot]', '-c', 'user.email=41898282+github-actions[bot]@users.noreply.github.com', 'commit-tree', tree, '-m', msg];
    if (hadBranch) commitArgs.push('-p', `refs/remotes/origin/${BRANCH}`);
    const commit = git(commitArgs);
    try {
      git(['push', 'origin', `${commit}:refs/heads/${BRANCH}`]);
      return commit;
    } catch (e) {
      if (i === attempts) throw e;
    }
  }
  return null;
}

function out(k, v) {
  const line = `${k}=${String(v).replace(/\n/g, ' ')}`;
  if (process.env.GITHUB_OUTPUT) require('fs').appendFileSync(process.env.GITHUB_OUTPUT, line + '\n');
  console.log(line);
}

function main(argv) {
  const cmd = argv[0];
  if (cmd === 'read') { console.log(JSON.stringify(readPin())); return; }
  if (cmd === 'active-ref') {
    const pin = readPin();
    console.log(isLive(pin, Date.now()) ? pin.ref : 'main');
    return;
  }
  if (cmd === 'write') { console.log(writePin(JSON.parse(argv[1]))); return; }
  if (cmd === 'clear') { console.log(writePin({})); return; }
  if (cmd === 'decide') {
    const e = process.env;
    const pin = readPin();
    const d = decide({
      event: e.DEMO_EVENT, ref: e.DEMO_REF, release: e.DEMO_RELEASE,
      pinHours: e.DEMO_PIN_HOURS, pin, now: Date.now(), runUrl: e.DEMO_RUN_URL,
    });
    out('skip', d.skip);
    out('ref', d.effectiveRef);
    out('pin_action', d.pinAction);
    out('reason', d.reason);
    out('summary', d.summary);
    out('current_pin', JSON.stringify(pin));
    if (d.newPin) out('new_pin', JSON.stringify(d.newPin));
    return;
  }
  console.error('usage: demo-pin.js read|decide|write <json>|clear|active-ref');
  process.exit(2);
}

if (require.main === module) main(process.argv.slice(2));

module.exports = { decide, isLive, parseHours, readPin, writePin, BRANCH, FILE, DEFAULT_HOURS };
