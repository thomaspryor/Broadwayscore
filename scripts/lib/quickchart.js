'use strict';
/**
 * QuickChart PNG renderer shared by the owner emails. Kept apart from traffic-report-email.js so a
 * caller does not inherit that module's GA4/PostHog env reads (workflow secret-gap audit).
 */
const QUICKCHART_URL = 'https://quickchart.io/chart';

/**
 * Render a Chart.js config to PNG via QuickChart's POST endpoint (no URL
 * length limit, no API key). Returns a Buffer, or null on any failure — the
 * caller then sends without that chart. `fetchImpl` is injectable for tests.
 */
async function renderChartPng(config, { width = 640, height = 260, timeoutMs = 15000, fetchImpl = fetch } = {}) {
  try {
    const res = await fetchImpl(QUICKCHART_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chart: config, width, height, backgroundColor: 'white', devicePixelRatio: 2, format: 'png' }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) { console.error(`[email] QuickChart ${res.status}; sending without this chart`); return null; }
    const buf = Buffer.from(await res.arrayBuffer());
    // PNG signature check: an error page with a 200 must not go out as a broken image.
    if (buf.length < 100 || buf.readUInt32BE(0) !== 0x89504e47) { console.error('[email] QuickChart returned a non-PNG body; sending without this chart'); return null; }
    return buf;
  } catch (e) {
    console.error(`[email] QuickChart unreachable (${e.message}); sending without this chart`);
    return null;
  }
}

module.exports = { renderChartPng, QUICKCHART_URL };
