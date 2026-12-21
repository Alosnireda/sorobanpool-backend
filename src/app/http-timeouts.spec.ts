import http from 'node:http';
import net from 'node:net';
import { describe, expect, it } from 'vitest';
import { applyHttpTimeouts } from './http-setup.js';

describe('HTTP slowloris timeout protection', () => {
  it('closes a slow client connection that stalls sending headers', async () => {
    const server = http.createServer({ connectionsCheckingInterval: 25 }, (_req, res) => res.end('ok'));
    applyHttpTimeouts(server, {
      headersTimeoutMs: 50,
      requestTimeoutMs: 100,
      keepAliveTimeoutMs: 50,
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as net.AddressInfo;

    const closed = await new Promise<boolean>((resolve) => {
      const client = net.createConnection({ port: addr.port, host: '127.0.0.1' }, () => {
        client.write('GET / HTTP/1.1\r\nHost: localhost\r\n');
      });
      // Drain the server's 408 reply: a paused socket never emits 'close'.
      client.resume();
      client.on('close', () => resolve(true));
      client.on('error', () => resolve(true));
    });

    expect(closed).toBe(true);
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
});
