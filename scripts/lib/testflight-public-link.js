'use strict';
// BRO-6150: classify the TestFlight public join page. No ASC key needed (cloud-safe).
const PUBLIC_LINK = 'https://testflight.apple.com/join/CxZYfkyn';
const CLOSED = /(isn.t|is not|no longer|not) accepting|beta is full|not available/i;
const OPEN = /View Broadway Scorecard Beta|Start Testing/i;

function classifyJoinPage(html) {
  const text = String(html || '');
  if (!text.trim()) return { open: false, reason: 'empty-page' };
  if (CLOSED.test(text)) return { open: false, reason: 'not-accepting-testers' };
  if (!/Join the .* beta/i.test(text)) return { open: false, reason: 'not-a-join-page' };
  return { open: OPEN.test(text), reason: OPEN.test(text) ? 'open' : 'no-join-step' };
}

async function fetchJoinPage(url = PUBLIC_LINK, fetchImpl = fetch) {
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(20000) });
  if (!res.ok) return { open: false, reason: `http-${res.status}` };
  return classifyJoinPage(await res.text());
}

module.exports = { PUBLIC_LINK, classifyJoinPage, fetchJoinPage };
if (require.main === module) {
  fetchJoinPage().catch(e => ({ open: false, reason: `fetch-error: ${e.message}` })).then(r => { console.log(JSON.stringify(r)); process.exitCode = r.open ? 0 : 1; });
}
