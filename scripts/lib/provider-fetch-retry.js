'use strict';
// Shared transient-vs-auth classification and a single retry for affiliate
// provider fetches (Impact, PostHog). Used by the daily health monitor
// (check-affiliate-health.js) and the weekly report (affiliate-stats.js via
// affiliate-report.js). Moved here from check-affiliate-health.js in BRO-8220:
// the 2026-11-22 Impact 503 blanked the weekly report's context box because
// the report's baseline fetch had no retry, while the monitor's did.

const RETRY_DELAY_MS = 2000; // after a timeout/abort
// A provider-side 5xx/429 needs longer than a timeout retry to clear: the
// 2026-10-09 PostHog 503 paged CRITICAL from a single attempt (BRO-4945).
const HTTP_RETRY_DELAY_MS = 15000;

// Some SDKs throw on 2xx error envelopes. In that case check for the
// provider's embedded HTTP error before considering auth / transport text.
// Non-2xx status always wins over free text, even when it looks transient.
function statusOf(err) {
  const statuses = [err?.status, err?.statusCode, err?.response?.status];
  for (const raw of statuses) {
    if (typeof raw !== 'number' && !(typeof raw === 'string' && /^[1-5]\d\d$/.test(raw))) continue;
    const status = Number(raw);
    if (!Number.isInteger(status) || status < 100 || status > 599) continue;
    if (status < 200 || status >= 300) return status;
    // A 2xx envelope can wrap a second, more specific structured failure.
  }
  const msg = typeof err?.message === 'string' ? err.message : '';
  const match = /\bHTTP[ \t]+([1-5]\d\d)\b/i.exec(msg);
  return match ? Number(match[1]) : null;
}

function failureKind(err) {
  const status = statusOf(err);
  if (status && (status < 200 || status >= 300)) {
    if (status === 401 || status === 403) return 'auth';
    if (status === 408 || status === 429 || status >= 500) return 'HTTP';
    return 'permanent';
  }
  const message = typeof err?.message === 'string' ? err.message : '';
  if (/credentials missing|missing credentials|unauthori[sz]ed|authenticat|invalid (api[ _-]?)?(key|token|credentials)|credentials (?:rejected|invalid)/i.test(message)) return 'auth';
  if (err?.name === 'AbortError' || err?.name === 'TimeoutError' || /\b(?:aborted|timed out|timeout)\b/i.test(message)) return 'timeout';
  const network = /\bfetch failed\b|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up/i;
  if ([message, err?.code, err?.cause?.code].some((s) => typeof s === 'string' && network.test(s))) return 'network';
  return 'permanent';
}

function isAbortError(err) { return failureKind(err) === 'timeout'; }
function isTransientHttpError(err) { return failureKind(err) === 'HTTP'; }
function isTransientNetworkError(err) { return failureKind(err) === 'network'; }
function isAuthFetchError(err) { return failureKind(err) === 'auth'; }
function retryDelay(kind) {
  if (kind === 'timeout') return RETRY_DELAY_MS;
  if (kind === 'HTTP' || kind === 'network') return HTTP_RETRY_DELAY_MS;
  return 0;
}
function isTransientFetchError(err) { return retryDelay(failureKind(err)) > 0; }

const SAFE_PREFIXES = new Set(['[affiliate-health]', '[affiliate-stats]', '[monday-email]']);
const SAFE_LABELS = new Set(['impact', 'impact-actions', 'impact-baseline', 'impact-prior', 'posthog', 'posthog-surfaces']);

// Retry safe reads at most once. Never log a response, arbitrary prefix,
// exception, URL or unknown label, even outside Actions.
async function fetchWithOneRetry(fn, label, {
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  logPrefix = '[affiliate-health]',
} = {}) {
  try {
    return await fn();
  } catch (err) {
    const kind = failureKind(err);
    const delayMs = retryDelay(kind);
    if (!delayMs) throw err;
    const prefix = SAFE_PREFIXES.has(logPrefix) ? logPrefix : '[affiliate]';
    const provider = SAFE_LABELS.has(label) ? label : 'fetch';
    const detail = kind === 'HTTP' ? 'HTTP ' + statusOf(err) : kind;
    console.warn(prefix + ' ' + provider + ': transient error (' + detail + '), retrying once in ' + delayMs / 1000 + 's');
    await sleep(delayMs);
    return fn();
  }
}

module.exports = {
  RETRY_DELAY_MS,
  HTTP_RETRY_DELAY_MS,
  statusOf,
  isAbortError,
  isTransientHttpError,
  isTransientNetworkError,
  isTransientFetchError,
  isAuthFetchError,
  fetchWithOneRetry,
};
