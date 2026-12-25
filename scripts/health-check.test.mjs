import { after, afterEach, beforeEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { _enableScrapingBeeForTests } = require('./lib/sb-switch');
const childProcess = require('node:child_process');
let response;
let failure;
let calls = [];

// health-check captures execSync on import. Stub it first so these tests run
// the real checkAPICredits -> runCreditCheck -> JSON.parse path without network I/O.
const execMock = mock.method(childProcess, 'execSync', (command) => {
  assert.match(command, /^curl /);
  assert.match(command, /https:\/\/(api\.(scrapingdog|browserbase|brightdata)|app\.scrapingbee)\.com\//);
  calls.push(command);
  if (failure) throw failure;
  return typeof response === 'function' ? response(command) : response;
});
const { checkAPICredits } = require('./health-check.js');
execMock.mock.restore();

const envKeys = ['SCRAPINGBEE_API_KEY', 'SCRAPINGDOG_API_KEY',
  'BRIGHTDATA_TOKEN', 'BRIGHTDATA_ZONE', 'BROWSERBASE_API_KEY', 'BROWSERBASE_PROJECT_ID'];
const savedEnv = Object.fromEntries(envKeys.map(key => [key, process.env[key]]));
beforeEach(() => {
  for (const key of envKeys) delete process.env[key];
  calls = [];
  response = undefined;
  failure = undefined;
});
afterEach(() => _enableScrapingBeeForTests(false));
after(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

for (const [provider, keys, prefix, healthy] of [
  ['ScrapingBee', ['SCRAPINGBEE_API_KEY'], 'usage', { max_api_credit: 1000, used_api_credit: 100 }],
  ['ScrapingDog', ['SCRAPINGDOG_API_KEY'], 'account', { requestLimit: 1000, requestUsed: 100 }],
  ['Browserbase', ['BROWSERBASE_API_KEY', 'BROWSERBASE_PROJECT_ID'], 'usage', { browserMinutes: 0 }],
]) {
  function check(body) {
    if (provider === 'ScrapingBee') _enableScrapingBeeForTests(true);
    for (const key of keys) process.env[key] = 'test-only';
    response = body;
    const row = checkAPICredits().find(row => row.name === `Credits: ${provider}`);
    assert.equal(calls.length, 1, 'only the selected provider is fetched');
    assert.doesNotMatch(JSON.stringify(row), /test-only|PRIVATE|unavailable|Check crashed|NaN/);
    return row;
  }

  for (const body of ['null', '{}', '[]', 'false', '"unavailable"', '{"detail":"PRIVATE"}']) {
    test(`${provider}: JSON ${body} yields a clean contract warning through runCreditCheck`, () => {
      const row = check(body);
      assert.equal(row.status, 'warn');
      assert.equal(row.message, `Unexpected ${prefix} response. Check the provider dashboard.`);
      assert.doesNotMatch(row.message, /Check crashed/);
    });
  }

  test(`${provider}: valid response still passes`, () => {
    const row = check(JSON.stringify(healthy));
    assert.equal(row.status, 'pass');
    assert.equal(row.message, provider !== 'Browserbase'
      ? '1k credits left (90%)' : '0 browser minutes used (cumulative)');
  });

  test(`${provider}: invalid JSON stays a warning`, () => {
    const row = check('PRIVATE not json');
    assert.equal(row.status, 'warn');
    assert.equal(row.message, 'API check failed. Check the provider dashboard.');
  });

  test(`${provider}: curl failure stays a warning`, () => {
    failure = new Error('curl PRIVATE test-only unavailable');
    const row = check('');
    assert.equal(row.status, 'warn');
    assert.equal(row.message, 'API check failed. Check the provider dashboard.');
  });

  test(provider + ': handles non-Error throws without disclosing the command', () => {
    assert.equal(check(() => { throw null; }).status, 'warn');
  });
}

test('ScrapingDog: exhausted credits still report error', () => {
  process.env.SCRAPINGDOG_API_KEY = 'test-only';
  response = JSON.stringify({ requestLimit: 1000, requestUsed: 1000 });
  const row = checkAPICredits().find(row => row.name === 'Credits: ScrapingDog');
  assert.equal(row.status, 'error');
  assert.equal(row.message, '0k credits left (0%)');
});

for (const account of [
  { requestLimit: 1000, requestUsed: 'PRIVATE' },
  { requestLimit: 'PRIVATE', requestUsed: 1 },
  { requestLimit: 1000, requestUsed: -1, detail: 'PRIVATE' },
]) {
  test('ScrapingDog: rejects invalid credit fields privately ' + JSON.stringify(account), () => {
    process.env.SCRAPINGDOG_API_KEY = 'test-only';
    response = JSON.stringify(account);
    const row = checkAPICredits().find(row => row.name === 'Credits: ScrapingDog');
    assert.equal(calls.length, 1);
    assert.equal(row.status, 'warn');
    assert.doesNotMatch(JSON.stringify(row), /PRIVATE|test-only|NaN/);
  });
}

function brightData(costs, balance = '{"balance":5432.10,"pending_costs":765.43}') {
  process.env.BRIGHTDATA_TOKEN = 'test-only';
  response = command => {
    if (command.includes('/customer/balance')) {
      return typeof balance === 'function' ? balance() : balance;
    }
    const cost = costs[calls.length - 2];
    if (cost instanceof Error) throw cost;
    return JSON.stringify({ fixture: { custom: { cost } } });
  };
  const row = checkAPICredits().find(row => row.name === 'Credits: Bright Data');
  assert.equal(calls.length, costs.length + 1);
  assert.match(calls[0], /customer\/balance/);
  if (costs.length) assert.match(calls[1], /zone\/cost\?zone=serp_api1&/);
  if (costs.length > 1) assert.match(calls[2], /zone\/cost\?zone=web_unlocker2&/);
  // The hint is serialized too. Neither amounts nor upstream strings are public.
  assert.doesNotMatch(JSON.stringify(row), /[0-9$]|PRIVATE|test-only|Check crashed/);
  return row;
}

for (const [total, status] of [[0, 'pass'], [250, 'pass'], [250.01, 'warn'], [400, 'warn'], [400.01, 'error']]) {
  test('Bright Data: monthly total ' + total + ' retains severity without printing amounts', () => {
    const row = brightData([Math.floor(total / 2), total - Math.floor(total / 2)]);
    assert.equal(row.status, status);
    if (status !== 'pass') assert.match(row.hint, /dashboard/);
  });
}

test('Bright Data: a failed zone does not suppress an independent alert', () => {
  assert.equal(brightData([new Error('PRIVATE'), 500]).status, 'error');
});

test('Bright Data: a duplicate zone counts once', () => {
  process.env.BRIGHTDATA_ZONE = 'serp_api1';
  assert.equal(brightData([240]).status, 'pass');
});

test('Bright Data: malformed balance still produces a redacted warning', () => {
  assert.equal(brightData([], 'PRIVATE invalid json').status, 'warn');
});

test('Bright Data: null balance retains an error without printing exceptions', () => {
  assert.equal(brightData([0, 0], 'null').status, 'error');
});

test('Bright Data: the balance response is never copied into the result', () => {
  assert.equal(brightData([0, 0], '{"balance":"PRIVATE","pending_costs":"PRIVATE"}').status, 'pass');
});

test('Bright Data: unexpected evaluation exceptions stay private and actionable', t => {
  t.mock.method(Date.prototype, 'toISOString', () => { throw new Error('PRIVATE diagnostic'); });
  assert.equal(brightData([]).status, 'error');
});

test('Bright Data: request failure cannot expose credentials', () => {
  const row = brightData([], () => { throw new Error('curl PRIVATE test-only'); });
  assert.equal(row.status, 'warn');
});

// BRO-6105: validate-data.js writes baseline.totalReviews as reviews[].length;
// the drift check must count the same way (_meta.stats.totalReviews differs).
test('baseline drift check counts reviews like validate-data baseline writer', async () => {
  const { readFileSync } = await import('node:fs');
  const hc = readFileSync(new URL('./health-check.js', import.meta.url), 'utf8');
  const block = hc.slice(hc.indexOf("runCheck('Sync: baseline drift'"));
  assert.match(block.slice(0, 1500), /const currentReviews = reviews\.reviews\.length;/);
  const vd = readFileSync(new URL('./validate-data.js', import.meta.url), 'utf8');
  assert.match(vd, /return reviews\.length;/);
});
