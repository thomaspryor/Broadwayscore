'use strict';

// BRO-10021. This job mirrors the public website only. Its storage policy
// never applies to private backups (see verify-private-mirror.js).
const https = require('node:https');
const { setTimeout: sleep } = require('node:timers/promises');

const retry = Symbol('retry');
const limit = 256 * 1024;

function validPart(part) {
  return /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,254}$/.test(part) &&
    !part.includes('..') && !/(?:\.git|\.atom|\.)$/i.test(part);
}

function checkedProject(buffer, name) {
  const json = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  const obj = JSON.parse(json);
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;

  // JSON.parse takes the last duplicate, even for escaped names. Count the
  // top-level fields of this already valid document as in the private guard.
  let keys = 0, depth = 0;
  for (const [t] of json.matchAll(/"(?:[^"\\]|\\.)*"|[{}[\]:]/g)) {
    if (t === '{' || t === '[') depth++;
    if (t === '}' || t === ']') depth--;
    if (depth === 1 && t === ':') keys++;
  }
  const web = 'https://gitlab.com/' + name;
  if (keys !== Object.keys(obj).length || obj.path_with_namespace !== name ||
      obj.web_url !== web || obj.http_url_to_repo !== web + '.git' ||
      obj.archived !== false || obj.default_branch !== 'main') return null;
  return obj;
}

// A wall-clock deadline covers DNS, TLS, headers and body together. Do not
// follow redirects, print errors/bodies or interpret POST response bodies.
function call(request, token, method, path, name) {
  return new Promise(resolve => {
    let settled = false, stream;
    const signal = AbortSignal.timeout(10000);
    const done = result => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', failed);
      resolve(result);
    };
    // Settle and release both sides even if the transport never emits a
    // terminal event on abort. Only GET can use the remaining retry budget.
    const failed = () => {
      if (settled) return;
      done(method === 'GET' ? retry : null);
      stream?.destroy();
      req.destroy();
    };
    const req = request({
      hostname: 'gitlab.com', method, path, agent: false, rejectUnauthorized: true,
      headers: { Accept: 'application/json', 'PRIVATE-TOKEN': token },
      signal,
    }, res => {
      res.on('error', failed);
      if (settled) return res.destroy();
      stream = res;
      res.on('close', () => done(null));
      const code = res.statusCode;
      if (method === 'POST') {
        // A disconnected POST is unconfirmed even when we received 201.
        // Count and discard the body, without retrying the mutation.
        const declared = res.headers['content-length'];
        if (res.headersDistinct?.['content-type']?.length > 1 ||
            res.headersDistinct?.['content-length']?.length > 1 ||
            (declared !== undefined && (!/^\d+$/.test(declared) || Number(declared) > limit))) {
          done(null);
          res.destroy();
          return;
        }
        let length = 0;
        res.on('data', chunk => {
          length += chunk.length;
          if (length > limit) {
            done(null);
            res.destroy();
          }
        });
        res.on('end', () => {
          const truncated = res.complete === false || (declared !== undefined && length !== Number(declared));
          done(truncated ? null : code);
        });
        return;
      }
      if (code !== 200) {
        done(code === 408 || code === 429 || (code >= 500 && code < 600) ? retry : null);
        res.destroy();
        return;
      }
      if (!/^application\/json(?:\s*;\s*charset=(?:utf-8|"utf-8"))?$/i.test(res.headers['content-type']) ||
          res.headersDistinct?.['content-type']?.length > 1 || Number(res.headers['content-length']) > limit) {
        done(null);
        res.destroy();
        return;
      }
      const chunks = [];
      let bytes = 0;
      res.on('data', chunk => {
        bytes += chunk.length;
        if (bytes <= limit) chunks.push(chunk);
        else {
          done(null);
          res.destroy();
        }
      });
      res.on('end', () => {
        if (settled || res.complete === false) return done(null);
        try { done(checkedProject(Buffer.concat(chunks), name)); } catch { done(null); }
      });
    });
    req.on('error', failed);
    signal.addEventListener('abort', failed, { once: true });
    req.end();
  });
}

async function verifyWebMirror(mode, env, { request = https.request, wait = sleep, report = console.log } = {}) {
  const namespace = env.GITLAB_NAMESPACE;
  const token = env.GITLAB_TOKEN;
  if (!['verify', 'capacity'].includes(mode) || typeof namespace !== 'string' ||
      namespace.length > 1024 || !namespace.split('/').every(validPart) ||
      typeof token !== 'string' || !/^[!-~]{1,1024}$/.test(token)) return null;

  const name = namespace + '/broadwayscorecard';
  const project = '/api/v4/projects/' + encodeURIComponent(name);
  const endpoint = project + (mode === 'capacity' ? '?statistics=true' : '');
  let info;
  for (let i = 0; i < 3; i++) {
    if (i) await wait(i * 1000);
    info = await call(request, token, 'GET', endpoint, name);
    if (info !== retry) break;
  }
  if (!info || info === retry) return null;

  if (mode === 'capacity') {
    const size = info.statistics?.repository_size;
    if (!Number.isSafeInteger(size) || size < 0) {
      report('::warning::GitLab storage stats unavailable. Skipping housekeeping.');
    } else {
      report('GitLab storage check complete.');
      if (size > 8000000000) {
        // Bind both operations to the immutable project id from this same
        // validated statistics response. A reused name cannot redirect them.
        if (!Number.isSafeInteger(info.id) || info.id <= 0) {
          report('::warning::No verified GitLab project ID. Skipping housekeeping.');
          return 'https://gitlab.com/' + name + '.git';
        }
        const maintenance = '/api/v4/projects/' + info.id + '/housekeeping?task=';
        // BRO-6363. Housekeeping is advisory. Do not replay a POST even
        // when we lose the response or GitLab is still doing the first task.
        for (const task of ['prune', 'eager']) {
          const status = await call(request, token, 'POST', maintenance + task, name);
          const prefix = status >= 200 && status < 300 ? '' : '::warning::GitLab ';
          const detail = Number.isInteger(status) ? 'HTTP ' + status : 'no complete response';
          report(prefix + 'housekeeping ' + task + ': ' + detail);
        }
      }
    }
  }
  return 'https://gitlab.com/' + name + '.git';
}

module.exports = { verifyWebMirror };

if (require.main === module) {
  process.exitCode = 1;
  if (process.argv.length === 3) {
    const mode = process.argv[2];
    verifyWebMirror(mode, process.env).then(url => {
      if (!url) return;
      if (mode === 'verify') process.stdout.write(url);
      process.exitCode = 0;
    }).catch(() => { process.exitCode = 1; });
  }
}
