'use strict';

const { check, validate, jobFile } = require('./ticket-entry-schema');

// GitHub's single-file API avoids a private clone, git logs and accidental
// staging of other data. Compare the blob SHA on each retry. Never rebase
// over a competing report or follow a redirect with the private token.
async function save(report, token, request = fetch) {
  validate(report);
  check(token);
  const repo = 'thomaspryor/broadway-scorecard-data';
  const file = 'analytics/ticket-entry.json';
  const api = (path, options = {}) => request('https://api.github.com/repos/' + repo + path, {
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(30000), redirect: 'error', ...options,
  });
  const path = '/contents/' + file;
  const read = async () => {
    const info = await api('');
    check(info.ok);
    const target = await info.json();
    check(target.private === true && target.full_name.toLowerCase() === repo && target.default_branch === 'main');
    const res = await api(path + '?ref=main');
    if (res.status === 404) return {};
    check(res.ok);
    const old = await res.json();
    check(old.type === 'file' && old.path === file && old.encoding === 'base64' &&
      /^[a-f0-9]{40}$/.test(old.sha) && !old.target && !old.submodule_git_url);
    return { sha: old.sha, content: old.content.replace(/\s/g, '') };
  };
  const content = Buffer.from(JSON.stringify(report) + '\n').toString('base64');
  const first = await read();
  if (first.content === content) return;
  if (first.sha) {
    const prior = JSON.parse(Buffer.from(first.content, 'base64').toString());
    validate(prior);
    check(prior.untilExclusive <= report.untilExclusive);
  }
  const body = JSON.stringify({ message: 'analytics: ticket entry comparison', branch: 'main', sha: first.sha, content });
  for (let i = 0; i < 3; i++) {
    const res = await api(path, { method: 'PUT', body });
    check(res.ok || res.status === 409);
    const current = await read();
    if (current.content === content) return;
    check(!res.ok && current.sha === first.sha);
  }
  check(false);
}

async function main() {
  check(process.argv[2] === '--save');
  const report = JSON.parse(require('node:fs').readFileSync(jobFile(), 'utf8'));
  await save(report, process.env.REVIEW_TEXTS_TOKEN);
}

module.exports = { save };
if (require.main === module) main().catch(() => {
  console.error('Ticket entry report unavailable.');
  process.exitCode = 1;
});
