import { once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import { performance } from 'node:perf_hooks';
import { Test, type TestingModule } from '@nestjs/testing';
import { CacheService } from '@/cache/cache.service';
import { DuffelRateBudgetService } from '@/supplier/core/duffel-rate-budget.service';
import {
  createDuffelSdk,
  DUFFEL_SDK,
  DUFFEL_SDK_CONFIGURATION,
} from '@/supplier/core/duffel-sdk.provider';
import { DuffelOrderAdapter } from '@/supplier/order/duffel-order.adapter';

it('[A20] waits at least 130 seconds and accepts late evidence after an uncertain create', async () => {
  jest.useRealTimers();
  const held: ServerResponse[] = [];
  const server = createServer((request, response) => {
    if (request.method !== 'POST' || request.url !== '/air/orders') {
      response.writeHead(404).end();
      return;
    }
    request.on('end', () => held.push(response));
    request.resume();
  });
  let moduleRef: TestingModule | undefined;
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw Error('Missing loopback listener');
    const config = {
      token: 'duffel_test_held_response',
      basePath: 'http://127.0.0.1:' + address.port,
    };
    moduleRef = await Test.createTestingModule({
      providers: [
        DuffelOrderAdapter,
        DuffelRateBudgetService,
        { provide: DUFFEL_SDK, useValue: createDuffelSdk(config) },
        { provide: DUFFEL_SDK_CONFIGURATION, useValue: config },
        {
          provide: CacheService,
          useValue: { checkAndIncrement: async () => ({ allowed: true, current: 1 }) },
        },
      ],
    }).compile();

    const adapter = moduleRef.get(DuffelOrderAdapter);
    let recordEvidence!: (value: unknown) => void;
    const evidence = new Promise<unknown>((resolve) => {
      recordEvidence = resolve;
    });
    const started = performance.now();
    // Exercise the production default. Passing timeoutMs here could mask a regression.
    await expect(
      adapter.createOrder({
        selected_offers: ['off_held'],
        passengers: [{ id: 'pas_held' }],
        payments: [{ type: 'balance', amount: '137.25', currency: 'EUR' }],
        operationId: 'create-held',
        attemptId: 'attempt-held',
        onLateOrderEvidence: async (order) => recordEvidence(order),
      }),
    ).rejects.toMatchObject({ status: 504, message: 'Duffel order creation timed out.' });
    expect(performance.now() - started).toBeGreaterThanOrEqual(130000);
    expect(held).toHaveLength(1);

    // Timeout cannot establish order absence. The original request can still
    // supply evidence, without a second dispatch.
    const order = { id: 'ord_held', booking_reference: 'HELD01' };
    held[0].writeHead(201, { 'Content-Type': 'application/json' });
    held[0].end(JSON.stringify({ data: order }));
    await expect(evidence).resolves.toEqual(order);
    expect(held).toHaveLength(1);
  } finally {
    if (server.listening) {
      const closed = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await closed;
    }
    await moduleRef?.close();
  }
});
