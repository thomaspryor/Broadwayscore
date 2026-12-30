import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { once } from 'node:events';
import { createRequire } from 'node:module';

const { Agent, fetch } = createRequire(import.meta.url)('undici');

// BRO-10182: undici 7.30.1 threw an assertion nobody can catch (nodejs/undici#5360, gone in 7.30.5) when a site closed the
// connection while a page was still being read, which killed the whole job. Loading cheerio makes this package the one
// behind global fetch, so every script that parses pages was exposed.
test('a site that hangs up while its page is still being read does not crash the process', { timeout: 20_000 }, async (t) => {
  let size = 0;
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.once('data', () => {
      socket.write('HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n');
      setTimeout(() => socket.end(Buffer.alloc(size, 97)), 5);
    });
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const dispatcher = new Agent();
  t.after(() => {
    dispatcher.destroy().catch(() => {});
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  for (size = 70000; size < 180000; size += 9000) {
    const response = await fetch(`http://127.0.0.1:${server.address().port}`, { dispatcher });
    await new Promise((r) => { setTimeout(r, 40); });
    let got = 0;
    for await (const chunk of response.body) {
      got += chunk.length;
      await new Promise((r) => { setTimeout(r, 10); });
    }
    assert.equal(got, size, 'the whole page arrives');
  }
});
