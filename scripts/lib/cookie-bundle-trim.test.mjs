// BRO-8781: one outlet's cookie jar (thetimes, 186 cookies) grew past GitHub's
// 48 KB secret limit as a bundle on its own, so COOKIES_BUNDLE_4 failed to push
// every 6 hours for a week. extract-safari-cookies.py now trims ad/analytics
// trackers from an outlet that cannot fit alone, and leaves every other outlet
// untouched. This drives the real Python functions.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.join(here, '..', 'extract-safari-cookies.py');

function runPy(body) {
  const code = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("esc", ${JSON.stringify(script)})
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
${body}
`;
  const r = spawnSync('python3', ['-c', code], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}

const MAX = 46 * 1024;

test('oversized outlet: trackers trimmed, auth/bot cookies kept, bundle fits', () => {
  const out = runPy(`
big = [{"name": f"_ga_{i}", "value": "x" * 400, "domain": ".thetimes.com"} for i in range(120)]
keep = [{"name": n, "value": "v" * 300, "domain": ".thetimes.com"} for n in ["acs_tnl", "sacs_tnl", "blaize_jwt", "_px3", "pxcts", "nukt_mem", "access-decisions"]]
small = [{"name": "nyt-s", "value": "s", "domain": ".nytimes.com"}, {"name": "_ga", "value": "g", "domain": ".nytimes.com"}]
fitted, report = m.fit_oversized_outlets({"thetimes": big + keep, "nytimes": small}, {}, {"pushedAt": "t"}, ${MAX})
bundles = m.build_bundles(fitted, {}, {"pushedAt": "t"}, ${MAX})
import base64
sizes = [len(base64.b64encode(json.dumps(b).encode())) for b in bundles]
print(json.dumps({"times": [c["name"] for c in fitted["thetimes"]], "nyt": [c["name"] for c in fitted["nytimes"]], "report": report, "sizes": sizes}))
`);
  assert.deepEqual(out.times.sort(), ['_px3', 'access-decisions', 'acs_tnl', 'blaize_jwt', 'nukt_mem', 'pxcts', 'sacs_tnl']);
  // An outlet that fits is never trimmed, even of trackers.
  assert.deepEqual(out.nyt, ['nyt-s', '_ga']);
  assert.equal(out.report.length, 1);
  assert.deepEqual(out.report[0], ['thetimes', 127, 7, false]);
  for (const s of out.sizes) assert.ok(s <= MAX, `bundle ${s} > ${MAX}`);
});

test('still too big after trimming is reported, not hidden', () => {
  const out = runPy(`
huge = [{"name": f"auth_{i}", "value": "x" * 500, "domain": ".x.com"} for i in range(120)]
fitted, report = m.fit_oversized_outlets({"x": huge}, {}, {}, ${MAX})
print(json.dumps(report))
`);
  assert.deepEqual(out, [['x', 120, 120, true]]);
});
