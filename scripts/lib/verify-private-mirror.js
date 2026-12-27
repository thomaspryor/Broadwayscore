'use strict';

// BRO-10015. Run from the pinned sparse checkout, before each GitLab command.
// The caller captures stdout as the *only* remote Git may use. Never print
// response bodies, request errors or headers, even on the failure path.
const https = require('node:https');
const { setTimeout: wait } = require('node:timers/promises');

const retry = Symbol('retry');
const maxBytes = 256 * 1024;

function destination(namespace, slug) {
  if (!['broadway-scorecard-data', 'broadway-review-texts'].includes(slug)) return null;
  if (typeof namespace !== 'string' || !namespace || namespace.length > 1024) return null;
  for (const part of namespace.split('/')) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,254}$/.test(part) ||
        part.includes('..') || /(?:\.git|\.atom|\.)$/i.test(part)) return null;
  }
  return namespace + '/' + slug;
}

function checkedUrl(body, name) {
  const json = new TextDecoder('utf-8', { fatal: true }).decode(body);
  const obj = JSON.parse(json);
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;

  // JSON.parse keeps only the last value of a repeated key, even if a key
  // uses Unicode escapes. Count delimiters in the already valid top object,
  // skipping strings and nested values. Do not interpret any other fields.
  let keys = 0, depth = 0;
  for (const [t] of json.matchAll(/"(?:[^"\\]|\\.)*"|[{}[\]:]/g)) {
    if (t === '{' || t === '[') depth++;
    if (t === '}' || t === ']') depth--;
    if (depth === 1 && t === ':') keys++;
  }
  const web = 'https://gitlab.com/' + name;
  if (keys !== Object.keys(obj).length || obj.visibility !== 'private' ||
      obj.path_with_namespace !== name || obj.web_url !== web ||
      obj.http_url_to_repo !== web + '.git') return null;
  return obj.http_url_to_repo;
}

function readProject(name, token, get) {
  return new Promise(resolve => {
    const signal = AbortSignal.timeout(10000);
    const failed = err => resolve(signal.aborted || ['ECONNRESET', 'ETIMEDOUT'].includes(err.code) ? retry : null);
    // Native https.get does not follow redirects. A deadline (not an idle
    // socket timeout) includes DNS, TLS, headers and the streamed body.
    const req = get({
      hostname: 'gitlab.com', path: '/api/v4/projects/' + encodeURIComponent(name),
      agent: false, rejectUnauthorized: true, signal,
      headers: { Accept: 'application/json', 'PRIVATE-TOKEN': token },
    }, res => {
      res.on('error', failed);
      const code = res.statusCode;
      if (code !== 200) {
        resolve(code === 408 || code === 429 || (code >= 500 && code < 600) ? retry : null);
        res.destroy();
        return;
      }
      const type = res.headers['content-type'];
      if (!/^application\/json(?:\s*;\s*charset=(?:utf-8|"utf-8"))?$/i.test(type) ||
          res.headersDistinct?.['content-type']?.length > 1 ||
          Number(res.headers['content-length']) > maxBytes) {
        resolve(null);
        res.destroy();
        return;
      }
      const chunks = [];
      let bytes = 0;
      res.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > maxBytes) {
          resolve(null);
          res.destroy();
        } else chunks.push(chunk);
      });
      res.on('end', () => {
        try {
          resolve(res.complete && !signal.aborted ? checkedUrl(Buffer.concat(chunks), name) : null);
        } catch { resolve(null); }
      });
      res.on('close', () => resolve(null));
    });
    req.on('error', failed);
  });
}

async function verifyPrivateMirror(slug, env, get = https.get, delay = wait) {
  const name = destination(env.GITLAB_NAMESPACE, slug);
  const token = env.GITLAB_TOKEN;
  if (!name || typeof token !== 'string' || !/^[!-~]+$/.test(token)) return null;
  for (let attempt = 0; attempt <= 2; attempt++) {
    if (attempt) await delay(attempt * 1000);
    const url = await readProject(name, token, get);
    if (url !== retry) return url;
  }
  return null;
}

module.exports = { verifyPrivateMirror };

if (require.main === module) {
  process.exitCode = 1;
  if (process.argv.length === 3) {
    verifyPrivateMirror(process.argv[2], process.env).then(url => {
      if (!url) return;
      process.stdout.write(url);
      process.exitCode = 0;
    }).catch(() => { process.exitCode = 1; });
  }
}
