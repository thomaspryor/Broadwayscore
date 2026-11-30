import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { startAllowlistProxy, checkTarget, isPrivateAddress } = require('../../scripts/lib/connect-allowlist-proxy.js');

test('checkTarget allows only OpenAI/ChatGPT hosts on 443', () => {
  for (const ok of ['api.openai.com:443', 'chatgpt.com:443', 'ab.chatgpt.com:443', 'auth.openai.com:443', 'API.OpenAI.com:443']) {
    assert.ok(checkTarget(ok).host, ok);
  }
  for (const bad of [
    'github.com:443', 'api.github.com:443', 'api.openai.com:80', 'api.openai.com:22', 'api.openai.com',
    'api.openai.com.evil.com:443', 'evilapi.openai.com:443', 'a.b.chatgpt.com:443', 'chatgpt.com.:443', 'a..chatgpt.com:443', 'evilchatgpt.com:443',
    '127.0.0.1:443', '[::1]:443', '10.0.0.1:443', 'user@api.openai.com:443', 'api.openai.com/x:443', '', 'api.openai.com:443 x',
    'linear.app:443', 'api.linear.app:443', 'generativelanguage.googleapis.com:443',
  ]) {
    assert.equal(checkTarget(bad).host, undefined, `${bad} must be refused`);
  }
});

test('isPrivateAddress covers loopback, RFC1918, link-local, CGNAT and mapped v6', () => {
  for (const a of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1']) {
    assert.ok(isPrivateAddress(a), a);
  }
  for (const a of ['8.8.8.8', '104.18.0.1', '172.32.0.1', '2606:4700::1']) assert.ok(!isPrivateAddress(a), a);
});

const request = (port, text) => new Promise((resolve) => {
  const s = net.connect(port, '127.0.0.1', () => s.write(text));
  let out = '';
  s.on('data', (d) => { out += d; if (/\r\n\r\n/.test(out) && !text.startsWith('CONNECT api.openai')) s.end(); });
  s.on('close', () => resolve(out));
  s.on('error', () => resolve(out));
  setTimeout(() => { s.destroy(); }, 3000).unref();
});

test('the forwarder refuses non-CONNECT, disallowed targets and never dials them', async () => {
  const dialed = [];
  const p = await startAllowlistProxy({ dial: (t, cb) => { dialed.push(t.host); cb(new Error('no network in test')); } });
  try {
    assert.match(await request(p.port, 'GET http://api.openai.com/ HTTP/1.1\r\nHost: api.openai.com\r\n\r\n'), /^HTTP\/1.1 405/);
    assert.match(await request(p.port, 'CONNECT github.com:443 HTTP/1.1\r\n\r\n'), /^HTTP\/1.1 403/);
    assert.match(await request(p.port, 'CONNECT 127.0.0.1:38983 HTTP/1.1\r\n\r\n'), /^HTTP\/1.1 403/);
    assert.match(await request(p.port, 'CONNECT api.openai.com:22 HTTP/1.1\r\n\r\n'), /^HTTP\/1.1 403/);
    assert.deepEqual(dialed, []);
    assert.match(await request(p.port, 'CONNECT api.openai.com:443 HTTP/1.1\r\n\r\n'), /^HTTP\/1.1 502/);
    assert.deepEqual(dialed, ['api.openai.com']);
  } finally { await p.close(); }
});

test('an allowed CONNECT tunnels bytes both ways (echo server stands in for OpenAI)', async () => {
  const echo = net.createServer((c) => c.on('data', (d) => c.write(`echo:${d}`)));
  await new Promise((r) => echo.listen(0, '127.0.0.1', r));
  const p = await startAllowlistProxy({ dial: (t, cb) => { const s = net.connect(echo.address().port, '127.0.0.1', () => cb(null, s)); } });
  try {
    const out = await new Promise((resolve) => {
      const c = net.connect(p.port, '127.0.0.1', () => c.write('CONNECT api.openai.com:443 HTTP/1.1\r\n\r\n'));
      let got = '';
      c.on('data', (d) => {
        got += d;
        if (got.includes('200 Connection Established') && !got.includes('echo:')) c.write('hello');
        if (got.includes('echo:hello')) { c.destroy(); resolve(got); }
      });
      setTimeout(() => { c.destroy(); resolve(got); }, 3000).unref();
    });
    assert.match(out, /^HTTP\/1.1 200/);
    assert.match(out, /echo:hello/);
  } finally { await p.close(); echo.close(); }
});

test('via an upstream proxy it sends CONNECT host:443 and relays after the 200', async () => {
  let seen = '';
  const up = net.createServer((c) => c.once('data', (d) => { seen = d.toString(); c.write('HTTP/1.1 200 OK\r\n\r\nWELCOME'); }));
  await new Promise((r) => up.listen(0, '127.0.0.1', r));
  const p = await startAllowlistProxy({ upstream: `http://127.0.0.1:${up.address().port}` });
  try {
    const out = await new Promise((resolve) => {
      const c = net.connect(p.port, '127.0.0.1', () => c.write('CONNECT chatgpt.com:443 HTTP/1.1\r\n\r\n'));
      let got = '';
      c.on('data', (d) => { got += d; if (got.includes('WELCOME')) { c.destroy(); resolve(got); } });
      setTimeout(() => { c.destroy(); resolve(got); }, 3000).unref();
    });
    assert.match(seen, /^CONNECT chatgpt\.com:443 HTTP\/1\.1\r\n/);
    assert.match(out, /200 Connection Established[\s\S]*WELCOME/);
  } finally { await p.close(); up.close(); }
});
