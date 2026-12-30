import { createServer, type RequestListener } from 'node:http';
import { once } from 'node:events';
import { trackApiListener, waitForStartup } from './server';

async function withLoopback(handler: RequestListener, run: (origin: string) => Promise<void>) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw Error('Missing loopback listener');
    await run('http://127.0.0.1:' + address.port);
  } finally {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  }
}

it('keeps the exact API binding proof across chunk splits and log rollover', () => {
  const listener = trackApiListener('3141');
  const line = 'Fulfillment harness API listening at http://127.0.0.1:3141';
  listener.append(line);
  listener.append('5\n');
  expect(listener.bound()).toBe(false);
  listener.append(line.slice(0, 23));
  listener.append(line.slice(23) + '\x1b[0m\n' + 'x'.repeat(16000));
  listener.append('y'.repeat(16000));
  expect(listener.bound()).toBe(true);
});

it('waits for both genuine probes when frontend compilation takes over a second', async () => {
  const paths: string[] = [];
  await withLoopback(
    (req, res) => {
      paths.push(req.url ?? '');
      if (req.url === '/health/upstream') setTimeout(() => res.end('ok'), 1200);
      else res.end('ok');
    },
    async (origin) => {
      await waitForStartup(
        origin,
        origin,
        8000,
        () => true,
        () => undefined,
      );
      expect(paths.sort()).toEqual(['/health', '/health/upstream']);
    },
  );
}, 12000);

it('rejects missing binding proof even when both probes return success', async () => {
  await withLoopback(
    (_, res) => res.end('ok'),
    async (origin) => {
      await expect(
        waitForStartup(
          origin,
          origin,
          700,
          () => false,
          () => undefined,
        ),
      ).rejects.toThrow('API loopback listener unconfirmed');
    },
  );
});

it('reports HTTP status without following redirects or disclosing response data', async () => {
  await withLoopback(
    (req, res) => {
      if (req.url === '/health') res.writeHead(302, { Location: '/private' });
      res.end('private');
    },
    async (origin) => {
      await expect(
        waitForStartup(
          origin,
          origin,
          1000,
          () => true,
          () => undefined,
        ),
      ).rejects.toThrow(/\(API HTTP 302, frontend healthy, API loopback listener confirmed\)$/);
    },
  );
});

it('caps blocked probe time at the remaining startup deadline', async () => {
  await withLoopback(
    (req, res) => {
      if (req.url === '/health') res.end('ok');
    },
    async (origin) => {
      await expect(
        waitForStartup(
          origin,
          origin,
          1000,
          () => true,
          () => undefined,
        ),
      ).rejects.toThrow('frontend timed out');
    },
  );
}, 5000);
