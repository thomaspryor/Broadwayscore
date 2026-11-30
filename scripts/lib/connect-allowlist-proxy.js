'use strict';
/**
 * A CONNECT-only forwarder that tunnels to a short allowlist of hosts (BRO-5650).
 *
 * Codex's `codex exec` runs as the keyless sandbox user (scripts/lib/codex-sandbox.js). In a cloud
 * container the sandbox uid is firewalled from the loopback egress proxy, because that proxy adds
 * GitHub and Linear credentials for whoever connects. Codex still needs OpenAI, so the runner (which
 * may use the proxy) listens here on another loopback port and tunnels only to OpenAI's hosts:
 * a sandbox process asking this port for github.com, an IP literal, port 22 or a plain GET is refused.
 *
 * The tunnel is opaque bytes (TLS ends at OpenAI or at the container proxy's own CA, as for any client).
 * Upstream: the runner's own HTTPS_PROXY when set (CONNECT through it; that proxy resolves names, so the
 * private-address check below applies only to direct dials, and its URL may carry credentials: never log it),
 * otherwise a direct dial that refuses loopback, private and link-local addresses.
 */
const net = require('net');
const dns = require('dns');

// Exact names or one-label-deep subdomains of these. Anchored: "api.openai.com.evil.com" fails.
const DEFAULT_ALLOW = [
  /^(?:[a-z0-9-]+\.)?chatgpt\.com$/,
  /^(?:api|auth)\.openai\.com$/,
];

/** `host:port` of a CONNECT target -> { host, port } when allowed, else { reason }. */
function checkTarget(target, allow = DEFAULT_ALLOW) {
  const m = /^([^\s:@/\\[\]]+):(\d{1,5})$/.exec(String(target || ''));
  if (!m) return { reason: 'target is not a plain host:port' };
  const host = m[1].toLowerCase();
  if (host.endsWith('.') || host.includes('..')) return { reason: 'empty label' };
  if (Number(m[2]) !== 443) return { reason: 'only port 443 is allowed' };
  if (net.isIP(host)) return { reason: 'IP literals are not allowed' };
  if (!allow.some((re) => re.test(host))) return { reason: `${host} is not an allowed host` };
  return { host, port: 443 };
}

/** True for loopback, private, link-local, CGNAT, unspecified and multicast addresses. */
function isPrivateAddress(addr) {
  if (net.isIPv6(addr)) {
    const a = addr.toLowerCase();
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(a);
    if (mapped) return isPrivateAddress(mapped[1]);
    return a === '::' || a === '::1' || /^f[cd]/.test(a) || /^fe[89ab]/.test(a) || /^ff/.test(a);
  }
  const p = String(addr).split('.').map(Number);
  if (p.length !== 4 || p.some((n) => !(n >= 0 && n <= 255))) return true;
  const [a, b] = p;
  return a === 0 || a === 10 || a === 127 || a >= 224
    || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
}

/** Dial `host:port` directly, resolving once and refusing a private answer (no rebinding between check and connect). */
function dialDirect({ host, port }, cb) {
  dns.lookup(host, { all: true }, (err, addrs) => {
    if (err) return cb(err);
    // Every record is checked and the connect uses that exact address (no second lookup: no rebinding).
    const ok = addrs[0];
    if (!ok || addrs.some((a) => isPrivateAddress(a.address))) return cb(new Error(`${host} resolves to a private address`));
    const s = net.connect({ host: ok.address, port }, () => cb(null, s));
    s.once('error', (e) => cb(e));
    return undefined;
  });
}

/** Dial through an HTTP proxy (CONNECT). Resolves to a socket positioned after the proxy's 200. */
function dialViaProxy(proxyUrl, { host, port }, cb) {
  let u;
  try { u = new URL(proxyUrl); } catch (e) { return cb(e); }
  const s = net.connect({ host: u.hostname, port: Number(u.port) || 80 });
  let buf = Buffer.alloc(0);
  let done = false;
  const fail = (e) => { if (!done) { done = true; s.destroy(); cb(e); } };
  s.once('error', fail);
  s.setTimeout(30_000, () => fail(new Error('upstream proxy timed out')));
  s.once('connect', () => s.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n\r\n`));
  const onData = (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    const end = buf.indexOf('\r\n\r\n');
    if (end < 0) { if (buf.length > 16 * 1024) fail(new Error('upstream proxy reply too long')); return; }
    s.removeListener('data', onData);
    if (!/^HTTP\/1\.[01] 200/.test(buf.subarray(0, end).toString('latin1'))) return fail(new Error('upstream proxy refused the tunnel'));
    done = true;
    s.setTimeout(0);
    s.removeListener('error', fail);
    const rest = buf.subarray(end + 4);
    if (rest.length) s.unshift(rest);
    return cb(null, s);
  };
  s.on('data', onData);
  return undefined;
}

/**
 * Start the forwarder on 127.0.0.1 (port 0 = any). `dial(target, cb)` is injectable for tests.
 * -> Promise<{ port, url, close }>.
 */
function startAllowlistProxy({ allow = DEFAULT_ALLOW, upstream = null, dial = null, log = () => {} } = {}) {
  const dialer = dial || ((t, cb) => (upstream ? dialViaProxy(upstream, t, cb) : dialDirect(t, cb)));
  const sockets = new Set();
  const server = net.createServer((client) => {
    sockets.add(client);
    client.once('close', () => sockets.delete(client));
    client.on('error', () => client.destroy());
    let buf = Buffer.alloc(0);
    const refuse = (code, why) => { log(`refused: ${why}`); client.end(`HTTP/1.1 ${code}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); };
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const end = buf.indexOf('\r\n\r\n');
      if (end < 0) { if (buf.length > 16 * 1024) { client.removeListener('data', onData); refuse('431 Request Header Fields Too Large', 'header too long'); } return; }
      client.removeListener('data', onData);
      client.pause();
      const first = buf.subarray(0, end).toString('latin1').split('\r\n')[0];
      const m = /^CONNECT (\S+) HTTP\/1\.[01]$/.exec(first);
      if (!m) return refuse('405 Method Not Allowed', 'not a CONNECT');
      const t = checkTarget(m[1], allow);
      if (!t.host) return refuse('403 Forbidden', `${m[1]}: ${t.reason}`);
      const early = buf.subarray(end + 4);
      return dialer(t, (err, up) => {
        if (err) return refuse('502 Bad Gateway', `${t.host}: ${err.message}`);
        sockets.add(up);
        up.once('close', () => { sockets.delete(up); client.destroy(); });
        up.on('error', () => up.destroy());
        client.once('close', () => up.destroy());
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (early.length) up.write(early);
        up.pipe(client);
        client.pipe(up);
        return client.resume();
      });
    };
    client.on('data', onData);
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        port,
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise((r) => { for (const s of sockets) s.destroy(); server.close(() => r()); }),
      });
    });
  });
}

module.exports = { startAllowlistProxy, checkTarget, isPrivateAddress, DEFAULT_ALLOW };
