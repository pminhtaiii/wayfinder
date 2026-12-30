import { Test } from '@nestjs/testing';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { DefinitiveRejection } from '@/payment-fulfillment/ports/definitive-rejection';
import { DuffelRateBudgetService } from '@/supplier/core/duffel-rate-budget.service';
import { DUFFEL_SDK_CONFIGURATION, duffelSdkProvider } from '@/supplier/core/duffel-sdk.provider';
import { DuffelCancellationService } from '@/supplier/order/duffel-cancellation.service';
import { DuffelFulfillmentAdapter } from '@/supplier/order/duffel-fulfillment.adapter';
import { DuffelOrderAdapter } from '@/supplier/order/duffel-order.adapter';
import { DuffelRecoveryService } from '@/supplier/order/duffel-recovery.service';
import { OrderSnapshotNormalizer } from '@/supplier/order/order-snapshot.normalizer';
import { sendDuffelError, sendJson } from './supplier-response';

it.each([
  [422, 'cancellation_rejected', true],
  [422, 'invalid_request', false],
  [503, 'cancellation_rejected', false],
] as const)(
  'classifies the SDK cancellation confirmation %s / %s',
  async (status, code, rejected) => {
    const server = createServer((req, res) => {
      if (req.url === '/air/order_cancellations') {
        sendJson(res, 200, { data: { id: 'can_test', order_id: 'ord_test' } });
      } else if (req.url === '/air/order_cancellations/can_test/actions/confirm') {
        sendDuffelError(res, status, code, 'Controlled refusal', 'invalid_request_error');
      } else if (req.url === '/air/orders/ord_test') {
        sendJson(res, 200, { data: { id: 'ord_test' } });
      } else {
        res.writeHead(404).end();
      }
    });
    server.listen(0, '127.0.0.1');
    try {
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') throw Error('Missing supplier listener');
      const module = await Test.createTestingModule({
        providers: [
          DuffelFulfillmentAdapter,
          DuffelOrderAdapter,
          duffelSdkProvider,
          {
            provide: DUFFEL_SDK_CONFIGURATION,
            useValue: { basePath: 'http://127.0.0.1:' + address.port, token: 'controlled' },
          },
          {
            provide: DuffelRateBudgetService,
            useValue: { reserveAttempt: async () => ({ ok: true }) },
          },
          { provide: DuffelCancellationService, useValue: {} },
          { provide: DuffelRecoveryService, useValue: {} },
          { provide: OrderSnapshotNormalizer, useValue: {} },
        ],
      }).compile();
      try {
        const beforeInvoke = jest.fn(async () => {});
        const call = module.get(DuffelFulfillmentAdapter).cancelOrder('ord_test', { beforeInvoke });
        if (rejected) {
          await expect(call).rejects.toBeInstanceOf(DefinitiveRejection);
          await expect(call).rejects.toMatchObject({ purpose: 'ORDER_CANCEL' });
          expect(beforeInvoke).toHaveBeenCalledTimes(2);
        } else {
          await expect(call).rejects.toMatchObject({ status: 502 });
          expect(beforeInvoke).toHaveBeenCalledTimes(3);
        }
      } finally {
        await module.close();
      }
    } finally {
      server.close();
      server.closeAllConnections();
    }
  },
);
