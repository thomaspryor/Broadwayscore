#!/usr/bin/env node
/**
 * Demo pin (BRO-8970).
 *
 * When someone deploys a non-main ref to demo.broadwayscorecard.com on purpose
 * (vercel-demo.yml workflow_dispatch), the automatic triggers (schedule, push
 * to main) and the alias watchdog must not overwrite it until it is released
 * or expires.
 *
 * State = the demo alias itself. A pinned deploy carries two Vercel deployment
 * metadata keys (set with `vercel deploy --meta`):
 *   demoPinRef   the branch that was deployed on purpose
 *   demoPinUntil ISO time the pin expires
 * "Is demo pinned?" = read the deployment the alias points at and look at those
 * keys. No extra storage, no write token, and no ordering race between setting
 * the pin and setting the alias: they are the same act.
 *
 * Release: dispatch with ref=main or release_pin=true (deploys main, which
 * carries no pin keys). Expiry: the keys go stale and are ignored.
 *
 * CLI (needs VERCEL_TOKEN):
 *   node demo-pin.js current          print {ref,until,live} for the live alias; exit 3 on API error
 *   node demo-pin.js decide           read DEMO_EVENT/DEMO_REF/DEMO_RELEASE/DEMO_PIN_HOURS, print
 *                                     key=value lines (also appended to $GITHUB_OUTPUT)
 *   node demo-pin.js check            exit 0 when an auto deploy may alias, 10 when pinned,
 *                                     3 when the pin could not be read (fail safe: do not alias)
 */
'use strict';

const DOMAIN = 'demo.broadwayscorecard.com';
const DEFAULT_HOURS = 48;
const MAX_HOURS = 24 * 14;
const META_REF = 'demoPinRef';
const META_UNTIL = 'demoPinUntil';

function isLive(pin, now) {
  if (!pin || !pin.ref || !pin.until) return false;
  const exp = Date.parse(pin.until);
  return Number.isFinite(exp) && exp > now;
}

function parseHours(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_HOURS;
  return Math.min(n, MAX_HOURS);
}

// Pin a human can read, from deployment meta (null-safe).
function pinFromMeta(meta) {
  if (!meta || !meta[META_REF]) return null;
  return { ref: String(meta[META_REF]), until: meta[META_UNTIL] ? String(meta[META_UNTIL]) : null };
}

/**
 * decide(): what should this run do?
 *   event   github.event_name
 *   ref     dispatch input `ref` (ignored for non-dispatch events)
 *   release dispatch input release_pin
 *   pinHours dispatch input pin_hours
 *   pin     {ref, until} read from the live alias, or null
 *   now     epoch ms
 * Returns { skip, effectiveRef, newPin, reason, summary }.
 */
function decide({ event, ref, release, pinHours, pin, now }) {
  const t = now == null ? Date.now() : now;
  const live = isLive(pin, t);

  if (event === 'workflow_dispatch') {
    const wantRelease = release === true || release === 'true';
    const target = wantRelease || !ref || ref === 'null' ? 'main' : ref;
    if (target === 'main') {
      return {
        skip: false, effectiveRef: 'main', newPin: null,
        reason: wantRelease ? 'release_pin requested' : 'dispatch of main',
        summary: live ? `Pin to ${pin.ref} released; deploying main.` : 'No live pin; deploying main.',
      };
    }
    if (pinHours !== undefined && pinHours !== '' && Number(pinHours) === 0) {
      return {
        skip: false, effectiveRef: target, newPin: null,
        reason: `dispatch of ${target} with pin_hours=0 (no pin)`,
        summary: `Deploying ${target} WITHOUT a pin (pin_hours=0): the next automatic run will replace it.`,
      };
    }
    const hours = parseHours(pinHours);
    const newPin = { ref: target, until: new Date(t + hours * 3600 * 1000).toISOString() };
    return {
      skip: false, effectiveRef: target, newPin,
      reason: `dispatch of ${target} pins demo for ${hours}h`,
      summary: `Demo will be pinned to ${target} until ${newPin.until}. Automatic deploys skip until then; release with release_pin=true or a dispatch of main.`,
    };
  }

  // Automatic triggers (schedule, push to main, ...).
  if (live) {
    return {
      skip: true, effectiveRef: 'main', newPin: null,
      reason: `demo pinned to ${pin.ref} until ${pin.until}`,
      summary: `Skipped: demo is pinned to ${pin.ref} until ${pin.until}. Release with a dispatch of release_pin=true or ref=main.`,
    };
  }
  return {
    skip: false, effectiveRef: 'main', newPin: null,
    reason: pin ? `pin to ${pin.ref} expired ${pin.until}` : 'no pin',
    summary: pin ? `Pin to ${pin.ref} expired ${pin.until}; deploying main.` : 'No pin; deploying main.',
  };
}

// ---- Vercel read (CLI only; decide() stays pure) ----

async function api(path) {
  const token = process.env.VERCEL_TOKEN;
  if (!token) throw new Error('VERCEL_TOKEN not set');
  const r = await fetch(`https://api.vercel.com${path}`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error(`${path} -> HTTP ${r.status}`);
  return r.json();
}

// Returns the pin ({ref, until}) or null when the alias deployment has none.
// Throws on API errors so callers can fail safe.
async function readCurrentPin(attempts = 3) {
  let last;
  for (let i = 1; i <= attempts; i++) {
    try { return await readCurrentPinOnce(); } catch (err) {
      last = err;
      if (i < attempts) await new Promise((r) => setTimeout(r, 3000 * i));
    }
  }
  throw last;
}

async function readCurrentPinOnce() {
  const a = await api(`/v4/aliases/${DOMAIN}`);
  const id = a.deploymentId || (a.deployment && a.deployment.id);
  if (!id) throw new Error('alias has no deployment');
  const d = await api(`/v13/deployments/${id}`);
  return pinFromMeta(d.meta);
}

function out(k, v) {
  const line = `${k}=${String(v).replace(/\n/g, ' ')}`;
  if (process.env.GITHUB_OUTPUT) require('fs').appendFileSync(process.env.GITHUB_OUTPUT, line + '\n');
  console.log(line);
}

async function main(argv) {
  const cmd = argv[0];
  const e = process.env;
  if (cmd === 'current') {
    try {
      const pin = await readCurrentPin();
      console.log(JSON.stringify({ ...(pin || {}), live: isLive(pin, Date.now()) }));
    } catch (err) {
      console.error(`demo-pin: cannot read pin: ${err.message}`);
      process.exit(3);
    }
    return;
  }
  if (cmd === 'check') {
    let pin;
    try { pin = await readCurrentPin(); } catch (err) {
      console.error(`demo-pin: cannot read pin (${err.message}); failing safe, not aliasing`);
      process.exit(3);
    }
    if (isLive(pin, Date.now())) { console.log(`pinned to ${pin.ref} until ${pin.until}`); process.exit(10); }
    console.log('no live pin');
    return;
  }
  if (cmd === 'decide') {
    const dispatch = e.DEMO_EVENT === 'workflow_dispatch';
    let pin = null;
    let readError = '';
    if (!dispatch) {
      try { pin = await readCurrentPin(); } catch (err) { readError = err.message; }
    }
    if (readError) {
      // Fail safe: an automatic run that cannot tell must not overwrite a possible pin.
      out('read_error', true);
      out('skip', true); out('ref', 'main'); out('pin_ref', ''); out('pin_until', '');
      out('reason', `could not read pin (${readError})`);
      out('summary', `Skipped: could not read the demo pin (${readError}). Failing safe; the next run retries.`);
      return;
    }
    const d = decide({ event: e.DEMO_EVENT, ref: e.DEMO_REF, release: e.DEMO_RELEASE, pinHours: e.DEMO_PIN_HOURS, pin, now: Date.now() });
    out('skip', d.skip);
    out('ref', d.effectiveRef);
    out('pin_ref', d.newPin ? d.newPin.ref : '');
    out('pin_until', d.newPin ? d.newPin.until : '');
    out('reason', d.reason);
    out('summary', d.summary);
    return;
  }
  console.error('usage: demo-pin.js current|check|decide');
  process.exit(2);
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(`demo-pin: unexpected error: ${err && err.message}`);
    process.exit(3);
  });
}

module.exports = { decide, isLive, parseHours, pinFromMeta, META_REF, META_UNTIL, DEFAULT_HOURS };
