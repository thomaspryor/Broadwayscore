#!/usr/bin/env node
/**
 * Read real Playbill photos with the live function's exact model request
 * (supabase/functions/theatr-screenshot-import/playbill.mjs) and print what
 * the app would get. Nothing is written anywhere (BRO-10205).
 *
 * Run it on real photos before changing the prompt:
 *   npx tsx scripts/playbill-photo-smoke.mjs photo.jpg https://.../cover.jpg
 * From cloud: node scripts/cloud-run-script.js scripts/playbill-photo-smoke.mjs <url> [...]
 *
 * --tile puts all the photos side by side in ONE image first (a pile of
 * Playbills); otherwise each photo is its own call, up to 12.
 * Needs ANTHROPIC_API_KEY; one model call per photo.
 */
import './lib/llm-usage-install.js'; // LLM spend meter: keep it the first import (BRO-5043)
import { readFile } from 'node:fs/promises';
import sharp from 'sharp';
import Anthropic from '@anthropic-ai/sdk';
import { MODEL } from '../supabase/functions/theatr-screenshot-import/prompt.mjs';
import {
  PLAYBILL_OUTPUT_SCHEMA,
  PLAYBILL_SYSTEM_PROMPT,
  normalizePlaybillShows,
  playbillAsk,
} from '../supabase/functions/theatr-screenshot-import/playbill.mjs';

const args = process.argv.slice(2);
const sources = args.filter((a) => !a.startsWith('--'));
if (args.includes('--help') || args.includes('-h') || sources.length === 0) {
  console.log('Usage: npx tsx scripts/playbill-photo-smoke.mjs [--tile] <photo path or URL> [...]  (needs ANTHROPIC_API_KEY)');
  process.exit(sources.length === 0 && !args.includes('--help') && !args.includes('-h') ? 2 : 0);
}
if (sources.length > 12) {
  console.error('At most 12 photos per run.');
  process.exit(2);
}
if (!process.env.ANTHROPIC_API_KEY) {
  console.error('ANTHROPIC_API_KEY is not set.');
  process.exit(2);
}

async function load(src) {
  if (!/^https?:/.test(src)) return readFile(src);
  // fetch-guard-ok: a plain image download named on the command line, not a scrape
  const res = await fetch(src, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

/** Same downscale as the app: long edge 1568px, JPEG 0.85. */
const toJpeg = (buf) => sharp(buf).rotate().resize({ width: 1568, height: 1568, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 85 }).toBuffer();

async function tile(bufs) {
  const cols = Math.ceil(Math.sqrt(bufs.length));
  const [w, h] = [420, 640];
  const cells = await Promise.all(bufs.map((b) => sharp(b).rotate().resize({ width: w - 30, height: h - 30, fit: 'inside' }).toBuffer()));
  return sharp({ create: { width: cols * w, height: Math.ceil(bufs.length / cols) * h, channels: 3, background: '#7a5c3e' } })
    .composite(cells.map((input, i) => ({ input, left: (i % cols) * w + 15, top: Math.floor(i / cols) * h + 15 })))
    .png().toBuffer();
}

const client = new Anthropic();
const today = new Date().toISOString().slice(0, 10);
let failed = 0;

async function read(label, buf) {
  const started = Date.now();
  const res = await client.messages.create({
    model: MODEL,
    max_tokens: 16000,
    system: PLAYBILL_SYSTEM_PROMPT,
    output_config: { effort: 'low', format: { type: 'json_schema', schema: PLAYBILL_OUTPUT_SCHEMA } },
    messages: [{ role: 'user', content: [
      { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: (await toJpeg(buf)).toString('base64') } },
      { type: 'text', text: playbillAsk(1) },
    ] }],
  });
  const text = res.content.find((c) => c.type === 'text');
  if (res.stop_reason !== 'end_turn' || !text) throw new Error(`stop_reason=${res.stop_reason}`);
  const raw = JSON.parse(text.text);
  const { shows, dropped, unnamed } = normalizePlaybillShows(raw, today);
  console.log(`\n${label}\n  ${((Date.now() - started) / 1000).toFixed(1)}s, ${res.usage.input_tokens} in / ${res.usage.output_tokens} out, unreadable ${raw.unreadable_images}, unnamed ${unnamed}, dropped ${dropped}`);
  for (const s of shows) console.log(`  - ${JSON.stringify(s)}`);
}

async function attempt(label, fn) {
  try { await fn(); } catch (err) { failed++; console.log(`\n${label}\n  FAILED ${err instanceof Error ? err.message : err}`); }
}

if (args.includes('--tile')) {
  await attempt(`${sources.length} photos in one`, async () => read(`${sources.length} photos in one`, await tile(await Promise.all(sources.map(load)))));
} else {
  await Promise.all(sources.map((src) => attempt(src, async () => read(src, await load(src)))));
}
process.exitCode = failed ? 1 : 0; // not exit(): the spend meter still has to write
