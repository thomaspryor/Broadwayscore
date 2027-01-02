#!/usr/bin/env node
// BRO-9992. The audit CLIs also drive private diagnostics and alerts. At the
// shared job boundary read both streams, but only ever emit fixed messages.
// Never print a line, a regex capture, an exception or a provider name.
const { StringDecoder } = require('node:string_decoder');

const INCOMPLETE = '::warning::Spend report incomplete or unrecognized. Check the audit in a private session.';
const MAX_BYTES = 256 * 1024;
const MAX_LINE = 8192;

async function summarize(kind, input, write) {
  const events = new Set();
  const add = msg => events.add(msg);
  let budget = false, scoring = false, guard = false, saved = false, invoices = false;
  let unknown = false;

  function consume(line) {
    if (!line.trim()) return;
    if (line.length > MAX_LINE || /[\0\uFFFD]/.test(line)) { unknown = true; return; }
    if (kind === 'invoices') {
      if (line.startsWith('::warning title=LLM spend gap::')) {
        add('::warning title=LLM spend gap::A ledger differs from the recorded receipts.');
        return;
      }
      if (line.startsWith('::warning title=LLM receipt missing::')) {
        add('::warning title=LLM receipt missing::A vendor total for last month is not recorded.');
        return;
      }
      if (/^\d{4}-\d\d: no receipts in /.test(line)) {
        add('Missing receipts for the month.'); invoices = true; return;
      }
      if (/^\d{4}-\d\d .+: ledger \$/.test(line)) {
        if (line.includes('unpriced calls')) add('Some calls remain unpriced.');
        if (line.endsWith('no receipt recorded')) add('Missing receipt for a ledger entry.');
        else if (/ GAP over \d+%$/.test(line)) add('Invoice comparison found a gap.');
        else if (!line.endsWith(' ok')) { unknown = true; return; }
        invoices = true; return;
      }
    }
    if (kind === 'guards') {
      if (line.startsWith('Spend guard audit (last 7 days): ')) {
        if (guard) unknown = true;
        guard = true;
        if (line.includes('ledger missing or unreadable')) add('::warning::Guard ledger unavailable.');
        else if (line.endsWith(': no defects.')) add('Guard audit reported no defects.');
        else if (/: \d+ defect\(s\)/.test(line)) {
          if (/: [1-9]\d* defect/.test(line)) add('Spend guard defect reported.');
          if (line.includes('cap drift(s)')) add('Guard cap drift reported.');
        } else unknown = true;
        return;
      }
      if (line.startsWith('Wrote ')) { saved = true; return; }
      if (line.startsWith('  Data Validation fallback risk: ')) {
        if (line.includes('Incomplete history')) add('Guard trip history is partial or unavailable.');
        if (/[1-9]\d*\/\d+ day\(s\) with BD/.test(line)) add('Same-day guard trips recorded.');
        if (!line.includes('day(s) with BD')) unknown = true;
        return;
      }
      if (/^  .+: (?:DEFECT|DISABLED|ACCEPTED|OK|NO DATA|SHADOW|UNCERTAIN): /.test(line)) {
        if (line.includes(': DEFECT:')) add('Spend guard defect reported.');
        if (line.includes('CAP DRIFT:')) add('Guard cap drift reported.');
        if (line.includes('ceiling is 0')) add('A guard ceiling is disabled.');
        if (/: (?:UNCERTAIN|NO DATA): |at least \d+ trip/.test(line)) add('Guard trip history is partial or unavailable.');
        if (line.includes('unpriced')) add('Some trips remain unpriced.');
        return;
      }
      if (line.startsWith('guard-audit.js failed:')) { add('::error::Spend guard audit failed.'); return; }
    }
    if (kind === 'providers') {
      if (line.startsWith('::error::provider-spend-daily.jsonl is stale/discontinuous')) {
        add('::error::Provider history is stale or discontinuous.'); return;
      }
      if (line.startsWith('::warning::[provider-spend]')) {
        add('::warning::Provider ledger coverage is partial.'); return;
      }
      if (line.startsWith('[llm-scoring]')) { add('::warning::Rolling scoring check unavailable.'); return; }
      if (/^  \S/.test(line)) {
        if (line.includes('CAP EXHAUSTED')) add('Provider cap exhausted.');
        if (line.includes('near cap')) add('Provider usage near cap.');
        if (line.includes('coverage low')) add('Provider attribution coverage low.');
        if (line.includes('unknown') || line.includes('baseline day')) add('Some usage is unmeasured.');
        if (!/No timed calls| p50=| · | credits | attribution:|cr \/ |cap|CAP EXHAUSTED|coverage low|unknown|baseline day|ride-out pack/.test(line)) unknown = true;
        return;
      }
      if (line.startsWith('[provider-spend] Browserbase allowance')) { add('Check allowance expiry.'); return; }
      const row = line.replace(/^\[provider-spend\] \d{4}-\d\d-\d\d: /, '');
      if (row !== line) {
        if (/^(OVER BUDGET:|Could not measure:|Within budget · )/.test(row)) {
          if (budget) unknown = true;
          budget = true;
          if (row.startsWith('OVER')) add('Provider spend over budget.');
          if (row.startsWith('Could')) add('Provider spend unmeasured.');
          return;
        }
        if (/^LLM scoring (?:\$[\d.]+ \(\d+ run summaries\)|could not measure)/.test(row)) {
          if (scoring) unknown = true;
          scoring = true;
          if (row.includes('could not measure')) add('Scoring spend unmeasured.');
          if (row.includes('line: OVER')) add('Scoring average over threshold.');
          return;
        }
        if (row.startsWith('session LLM (reviewer) spend ')) {
          if (row.includes('line: OVER')) add('Reviewer spend over threshold.');
          if (row.includes('unpriced')) add('Some reviewer calls remain unpriced.');
          return;
        }
        if (row.startsWith('attribution gap')) { add('Provider attribution gap.'); return; }
        if (/^(daily aggregate:|latency by provider)/.test(row)) return;
      }
    }
    if (line.startsWith('::error')) add('::error::Spend check reported an error.');
    else if (line.startsWith('::warning')) add('::warning::Spend check reported a warning.');
    if (/^::warning::.*(?:alarm|alerting|resolve) failed|^\[alert-router\].*fail/i.test(line)) {
      add('::warning::Spend alert delivery or resolution failed.'); return;
    }
    unknown = true;
  }

  const decoder = new StringDecoder('utf8');
  let pending = '', size = 0;
  // Drain even after overflow so the producer can finish writing its snapshot,
  // route alerts and return its own status without a broken pipe.
  for await (const chunk of input) {
    size += Buffer.byteLength(chunk);
    if (size > MAX_BYTES) { unknown = true; continue; }
    const lines = (pending + decoder.write(chunk)).split(/\r?\n/);
    pending = lines.pop();
    if (pending.length > MAX_LINE) { pending = ''; unknown = true; }
    for (const line of lines) consume(line);
  }
  consume(pending + decoder.end());
  const complete = (budget && scoring) || (guard && saved) || invoices;
  if (unknown || !complete || events.has('Spend guard defect reported.')) events.delete('Guard audit reported no defects.');
  for (const message of events) write(message);
  if (unknown || !complete) write(INCOMPLETE);
  else if (!events.size) write('Spend report checked.');
}

if (require.main === module) {
  summarize(process.argv[2], process.stdin, message => console.log(message)).catch(() => {
    console.error('::error::Spend report reader failed.');
    process.exitCode = 1;
  });
}
module.exports = { summarize };
