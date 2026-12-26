/**
 * Sentry noise filter for cut-off script downloads (BRO-7809, Sentry
 * BROADWAY-SCORECARD-37).
 *
 * A first-party chunk under /_next/static/ is compiled by the build before it
 * ships, so it can never contain a real syntax error. When a client throws a
 * SyntaxError inside one, the file reached that client cut off or altered: a
 * scraper or proxy that stops reading the response, a flaky network, a
 * tampering middlebox. The live file is intact (325,207 bytes, parses, same
 * md5 on every fetch) and the error positions varied from column 1,059 to
 * 176,576 across 51 events from 51 IPs in ~20 countries, all Chrome 133 on
 * Windows, with three different SyntaxError messages.
 *
 * Trade-off, accepted on purpose: a corrupted chunk served by one CDN edge or
 * one region would look the same as this noise and is now invisible in Sentry.
 * Compensating check: the post-deploy smoke test (tests/e2e/smoke.spec.ts, "no
 * first-party script fails to parse") fails if a clean browser cannot parse any
 * /_next/static script, so a chunk broken for every visitor still raises an alarm.
 * Revisit with sampling (keep 1 in N) if a regional-delivery incident ever needs
 * this signal back.
 *
 * Second class, same trade-off (BRO-9694, Dec 17 2026 spike): a script request
 * answered with an HTML page. One visitor behind a corporate network filter got
 * an HTML page for 12 different chunks AND /_vercel/speed-insights/script.js in
 * 90 seconds: 38 of the week's 45 Sentry errors, all "Unexpected token '<'" in a
 * one-frame stack. The non-hashed Speed Insights script failing too shows it was
 * the network, not a stale deploy (a stale deploy cannot break a file every build
 * serves). The browser gives exactly "Unexpected token '<'" (Chrome, Safari) or
 * "expected expression, got '<'" (Firefox) when it parses HTML as a script. The
 * JSON.parse wording ("Unexpected token '<', \"<!DOCTYPE\"... is not valid JSON")
 * is longer and keeps reporting. "<" is deliberately not a stale-deploy signal
 * (stale-deploy-reload.ts): a missing chunk gets a plain-text 404, and a network
 * filter would serve HTML again after a reload. The smoke test does not load the
 * Speed Insights script, so HTML served there is covered only by this trade-off.
 */

interface ChunkErrorEvent {
  exception?: {
    values?: Array<{
      type?: string;
      value?: string;
      stacktrace?: { frames?: Array<{ filename?: string }> };
    }>;
  };
}

// "/_next/static/chunks/b468fba8.47bfaad1005addc2.js", with or without the origin.
// Vercel's own first-party scripts (/_vercel/speed-insights/script.js) count too.
const NEXT_STATIC_ASSET = /(^|\/\/[^/]+)\/(_next\/static\/[^?#]*|_vercel\/(speed-)?insights\/script)\.js(\?|#|$)/;

// The messages a browser gives when it cannot parse a script that was cut off or
// altered (all three seen on BROADWAY-SCORECARD-37). An allowlist on purpose:
// a SyntaxError from our own code at runtime, such as JSON.parse on an HTML error
// page ("Unexpected token '<' ... is not valid JSON") or new RegExp(bad), also
// has frames in these chunks and must keep reporting.
const SCRIPT_PARSE_MESSAGE = /^(Unexpected end of input|Invalid or unexpected token|missing \) after argument list)$/;
// An HTML page parsed as a script (BRO-9694). Exact wording only, and only in a
// one-frame stack: the parse error is thrown at load, before any of our code runs.
const HTML_AS_SCRIPT_MESSAGE = /^(Unexpected token '<'|expected expression, got '<')$/;

/** True for a script-parse SyntaxError (cut-off file or HTML page) raised in a built first-party script. */
export function isTruncatedChunkError(event: ChunkErrorEvent | null | undefined): boolean {
  const values = event?.exception?.values;
  if (!values || values.length === 0) return false;
  return values.every(v => {
    if (v?.type !== 'SyntaxError' || typeof v.value !== 'string') return false;
    const frames = v.stacktrace?.frames;
    if (!frames || frames.length === 0) return false;
    const truncated = SCRIPT_PARSE_MESSAGE.test(v.value);
    const htmlAsScript = HTML_AS_SCRIPT_MESSAGE.test(v.value) && frames.length === 1;
    if (!truncated && !htmlAsScript) return false;
    return frames.every(f => typeof f.filename === 'string' && NEXT_STATIC_ASSET.test(f.filename));
  });
}
