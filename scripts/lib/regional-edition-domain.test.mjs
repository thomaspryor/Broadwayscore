// LIVE-DATA-LANE: reads data/outlet-registry.json (the registered muddystilettos alias is the thing under test); runs in check-corpus-drift.yml.
// BRO-9575: a regional edition subdomain of a registered outlet must validate
// (surrey.muddystilettos.co.uk was refused as domain-mismatch against london.muddystilettos.co.uk).
// Class guard: every outlet whose registered domain is a regional subdomain of a multi-edition
// publisher must register the parent domain as an alias.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { validateUrlDomain } = require('./url-discovery.js');
const registry = require('../../data/outlet-registry.json');

test('muddystilettos regional editions validate', () => {
  for (const host of ['surrey', 'london', 'cotswolds', 'kent']) {
    const r = validateUrlDomain(`https://${host}.muddystilettos.co.uk/christmas/review-x/`, 'muddystilettos');
    assert.equal(r.valid, true, `${host}: ${r.reason}`);
  }
});

test('muddystilettos still rejects a foreign host', () => {
  assert.equal(validateUrlDomain('https://example.com/review-x/', 'muddystilettos').valid, false);
});

test('multi-edition publishers register the parent domain alias', () => {
  const o = registry.outlets.muddystilettos;
  assert.ok((o.domainAliases || []).includes('muddystilettos.co.uk'));
});
