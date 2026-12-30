import { DuffelRateBudgetService } from '@/supplier/core/duffel-rate-budget.service';
import type { BudgetReservationResult } from '@/supplier/core/duffel-rate-budget.service';
import { DUFFEL_SDK, DUFFEL_SDK_CONFIGURATION } from '@/supplier/core/duffel-core.module';
import { Test, TestingModule } from '@nestjs/testing';
import { DuffelOrderAdapter } from '@/supplier/order/duffel-order.adapter';

export type SdkResponse = { data: unknown };

export let moduleRef: TestingModule | undefined;
export let adapter: DuffelOrderAdapter;
export let reserveAttempt: jest.Mock<Promise<BudgetReservationResult>, []>;
export let createCancellation: jest.Mock<Promise<SdkResponse>, [{ order_id: string }]>;
export let confirmCancellation: jest.Mock<Promise<SdkResponse>, [quoteId: string]>;
export let getOrder: jest.Mock<Promise<SdkResponse>, [orderId: string]>;
export let getOffer: jest.Mock<
  Promise<SdkResponse>,
  [offerId: string, params?: { return_available_services?: boolean }]
>;

beforeEach(async (): Promise<void> => {
  reserveAttempt = jest.fn<Promise<BudgetReservationResult>, []>().mockResolvedValue({
    ok: false,
    error: 'EXHAUSTED',
    retryAfterSeconds: 37,
    resetAt: '2026-10-02T00:00:00.000Z',
  });
  createCancellation = jest.fn<Promise<SdkResponse>, [{ order_id: string }]>();
  confirmCancellation = jest.fn<Promise<SdkResponse>, [quoteId: string]>();
  getOrder = jest.fn<Promise<SdkResponse>, [orderId: string]>();
  getOffer = jest.fn<
    Promise<SdkResponse>,
    [offerId: string, params?: { return_available_services?: boolean }]
  >();

  moduleRef = await Test.createTestingModule({
    providers: [
      DuffelOrderAdapter,
      {
        provide: DUFFEL_SDK,
        useValue: {
          orderCancellations: {
            create: createCancellation,
            confirm: confirmCancellation,
          },
          orders: { get: getOrder },
          offers: { get: getOffer },
        },
      },
      {
        provide: DUFFEL_SDK_CONFIGURATION,
        useValue: { token: 'duffel-test-token', basePath: 'http://127.0.0.1:4010' },
      },
      { provide: DuffelRateBudgetService, useValue: { reserveAttempt } },
    ],
  }).compile();

  adapter = moduleRef.get(DuffelOrderAdapter);
});

afterEach(async (): Promise<void> => {
  await moduleRef?.close();
  moduleRef = undefined;
  jest.useRealTimers();
  jest.restoreAllMocks();
});
