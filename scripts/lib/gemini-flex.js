/**
 * gemini-flex.js (BRO-10486): Google's half-price "flex" lane for Gemini calls that can wait a little.
 *
 * Flex is the same model and the same synchronous request at 50% of the list price, served from spare
 * capacity: Google may answer 503/429 when it is full, may hang for minutes, and never moves the
 * request to the standard lane by itself. So every call here has a patience limit and falls back to
 * the caller's own, unchanged request at the standard price. A flex answer carries
 * usageMetadata.serviceTier === 'flex', which is what the meter (gemini-usage-ledger.js) prices.
 *
 * How it is turned on: GEMINI_FLEX=1 on a workflow step: the meter's install() calls installFlex(), and every Gemini
 * fetch in that process tries flex first. For catch-up jobs only. Never set it on a step that
 * puts new reviews on the site or decides if one shows (gather, collect, scoring, rebuild, opening night, hidden-review votes).
 * Only global fetch is covered; https.request callers are not.
 */
'use strict';

const GENERATE_RE = /generativelanguage\.googleapis\.com\/.*:generateContent(\?|$)/;
const DEFAULT_PATIENCE_MS = 20_000;
const MAX_FAILS = 3; // flex failures in a row before this process stays on standard
const MAX_TOTAL_FAILS = 10; // and in all, so a lane that answers every other call cannot add 20s a time forever

/** The same request on the flex lane, or null when it is not a request we can move. Pure. */
function toFlex(url, init) {
  if (!GENERATE_RE.test(String(url || '')) || !init || init.flexTried || typeof init.body !== 'string') return null;
  let body;
  try { body = JSON.parse(init.body); } catch { return null; }
  if (!body || typeof body !== 'object' || body.serviceTier || body.service_tier) return null;
  return { ...init, body: JSON.stringify({ ...body, serviceTier: 'flex' }) };
}

/**
 * fetch() that tries flex for at most patienceMs (until the whole body is in), then sends the caller's
 * original request. The caller's own abort is passed on, never retried. Any status that is not about
 * capacity or the lane itself is the caller's answer. flexTried (ignored by fetch) keeps the
 * GEMINI_FLEX=1 wrapper from putting the fallback back on flex when a caller used flexFetch itself.
 */
async function flexFetch(fetchImpl, url, init, { patienceMs = DEFAULT_PATIENCE_MS, state = { fails: 0 }, maxFails = MAX_FAILS } = {}) {
  const flex = state.fails < maxFails && (state.total || 0) < MAX_TOTAL_FAILS ? toFlex(url, init) : null;
  if (!flex) return fetchImpl(url, init);
  const patience = new AbortController();
  const timer = setTimeout(() => patience.abort(), patienceMs);
  let answered = false;
  try {
    const signal = init.signal ? AbortSignal.any([init.signal, patience.signal]) : patience.signal;
    const res = await fetchImpl(url, { ...flex, signal });
    answered = true;
    const text = await res.text();
    const laneRefused = res.status === 429 || res.status >= 500 || (res.status === 400 && /service.?tier|flex/i.test(text));
    if (!laneRefused) {
      state.fails = 0;
      const headers = new Headers(res.headers);
      headers.delete('content-encoding'); // the text above is already decoded
      headers.delete('content-length');
      return new Response(text, { status: res.status, statusText: res.statusText, headers });
    }
  } catch (e) {
    if (init.signal && init.signal.aborted) throw e;
  } finally {
    clearTimeout(timer);
  }
  state.fails += 1;
  state.total = (state.total || 0) + 1;
  // Google may still bill it. Once headers are in, the meter's own body read counts the call, so only report before that.
  if (patience.signal.aborted && !answered && state.onAbandoned) state.onAbandoned(url);
  return fetchImpl(url, { ...init, flexTried: true });
}

/** A request we gave up on may still be billed: the meter counts it as a call of unknown size. Never throws. */
function onAbandoned(url) {
  try { const L = require('./gemini-usage-ledger'); L.recordUsage({ provider: 'gemini', model: L.modelFromUrl(url), usage: null }); } catch { /* record only */ }
}

const INSTALLED = Symbol.for('bsc.geminiFlex');
/** Wrap global fetch for this process when GEMINI_FLEX=1. Called by the meter after its own wrap, so each real attempt is metered. */
function installFlex(env = process.env) {
  if (env.GEMINI_FLEX !== '1' || globalThis[INSTALLED] || typeof globalThis.fetch !== 'function') return false;
  globalThis[INSTALLED] = true;
  const inner = globalThis.fetch;
  const state = { fails: 0, onAbandoned };
  globalThis.fetch = function geminiFlexFetch(input, init) {
    return typeof input === 'string' && GENERATE_RE.test(input) ? flexFetch(inner, input, init, { state }) : inner.apply(this, arguments);
  };
  return true;
}

module.exports = { toFlex, flexFetch, installFlex, DEFAULT_PATIENCE_MS, MAX_FAILS, MAX_TOTAL_FAILS };
