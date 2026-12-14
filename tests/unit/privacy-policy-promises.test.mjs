// BRO-9347: the privacy page promised a "Do Not Sell or Share" link on pages with
// ads, but no such link existed. Every opt-out the policy names must be real.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const policy = readFileSync('src/app/privacy/page.tsx', 'utf8');

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.tsx?$/.test(name)) out.push(p);
  }
  return out;
}

test('a "Do Not Sell or Share" link is promised only if one is rendered', () => {
  if (!/Do Not Sell or Share/i.test(policy)) return;
  const rendered = walk('src').filter(f => !f.includes('privacy/page.tsx'))
    .some(f => /Do Not Sell or Share/i.test(readFileSync(f, 'utf8')));
  assert.ok(rendered, 'the privacy page promises a "Do Not Sell or Share" link that no component renders');
});

test('without the link, the policy carries the CCPA 7025(g) statements and the ads code honors GPC', () => {
  if (/Do Not Sell or Share/i.test(policy)) return;
  assert.match(policy, /right to opt out/i, 'states the right to opt out');
  assert.match(policy, /frictionless manner/i, 'states GPC is processed in a frictionless manner');
  assert.match(policy, /To send the signal/i, 'says how to send the signal');
  assert.match(policy, /Another way to opt out/i, 'gives another way to opt out');
  const slot = readFileSync('src/components/ads/AdSlot.tsx', 'utf8');
  assert.match(slot, /wantsRestrictedProcessing\(\s*\(navigator[^)]*\)\.globalPrivacyControl/, 'AdSlot reads navigator.globalPrivacyControl');
  assert.match(slot, /data-restrict-data-processing/, 'AdSlot tags the ad request for restricted processing');
});
