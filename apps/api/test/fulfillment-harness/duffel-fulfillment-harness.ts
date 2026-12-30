import { BoundedSemaphore } from '@/payment-fulfillment/utils/bounded-semaphore';
import {
  CreateOrderInput,
  PassengerEnrichmentInput,
  PersistedOrderEvidence,
  PortInvocationControl,
} from '@/payment-fulfillment/ports';
import type { Provider } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { CacheService } from '@/cache/cache.service';
import { DUFFEL_SDK, DUFFEL_SDK_CONFIGURATION } from '@/supplier/core/duffel-core.module';
import { DuffelRateBudgetService } from '@/supplier/core/duffel-rate-budget.service';
import { DuffelCancellationService } from '@/supplier/order/duffel-cancellation.service';
import { DuffelFulfillmentAdapter } from '@/supplier/order/duffel-fulfillment.adapter';
import { DuffelOrderAdapter } from '@/supplier/order/duffel-order.adapter';
import { DuffelRecoveryService } from '@/supplier/order/duffel-recovery.service';
import { OrderSnapshotNormalizer } from '@/supplier/order/order-snapshot.normalizer';

export const transport: {
  fetchResponseBody: unknown;
  fetchError: unknown;
  fetchCalls: Array<{ input: RequestInfo | URL; init?: RequestInit }>;
} = { fetchResponseBody: undefined, fetchError: undefined, fetchCalls: [] };
export type SdkResponse = { data: unknown };
export type SdkListResponse = { data: unknown[]; meta?: { after?: string | null } };
export type DuffelSdkDouble = {
  offers: { get: jest.Mock<Promise<SdkResponse>, [offerId: string, options?: unknown]> };
  orders: {
    get: jest.Mock<Promise<SdkResponse>, [orderId: string]>;
    list: jest.Mock<Promise<SdkListResponse>, [params?: unknown]>;
  };
  orderCancellations: {
    create: jest.Mock<Promise<SdkResponse>, [input: { order_id: string }]>;
    confirm: jest.Mock<Promise<SdkResponse>, [quoteId: string]>;
    list: jest.Mock<Promise<SdkListResponse>, [params?: unknown]>;
  };
};

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export let adapter: DuffelFulfillmentAdapter;
export let mockOffersGet: DuffelSdkDouble['offers']['get'];
export let mockOrdersGet: DuffelSdkDouble['orders']['get'];
export let mockOrdersList: DuffelSdkDouble['orders']['list'];
export let mockCancellationCreate: DuffelSdkDouble['orderCancellations']['create'];
export let mockCancellationConfirm: DuffelSdkDouble['orderCancellations']['confirm'];
export let mockCancellationsList: DuffelSdkDouble['orderCancellations']['list'];
export let cacheCheck: jest.Mock<Promise<{ allowed: boolean; storeError: boolean }>>;

export let fetchResponseStatus: number;

export let boundaryOrder: string[];
export let testModules: TestingModule[] = [];
export let mockControl: PortInvocationControl;

export const validCreateOrderInput: CreateOrderInput = {
  offerId: 'off_test_123',
  passengers: [
    {
      id: 'pas_test_1',
      givenName: 'John',
      familyName: 'Doe',
      email: 'john.doe@example.com',
      phoneNumber: '+1234567890',
      bornOn: '1990-01-01',
      type: 'adult',
    },
  ],
  services: [{ serviceId: 'srv_bag_123', quantity: 2 }],
  metadata: {
    bookingIntentId: 'intent_123',
    paymentId: 'pay_123',
  },
  idempotencyKey: 'idem_key_123',
};

export const rawDuffelOrder = {
  id: 'ord_duffel_123',
  booking_reference: 'ABCDEF',
  total_amount: '160.00',
  total_currency: 'GBP',
  selected_offers: ['off_test_123'],
  payment_status: { awaiting_payment: false },
  metadata: {
    bookingIntentId: 'intent_123',
    paymentId: 'pay_123',
  },
  slices: [
    {
      duration: 'PT2H',
      segments: [
        {
          id: 'seg_1',
          origin: { iata_code: 'LHR' },
          destination: { iata_code: 'JFK' },
          departing_at: '2026-10-01T10:00:00Z',
          arriving_at: '2026-10-01T12:00:00Z',
        },
      ],
    },
  ],
  passengers: [
    {
      id: 'pas_test_1',
      given_name: 'John',
      family_name: 'Doe',
      born_on: '1990-01-01',
      email: 'john.doe@example.com',
      phone_number: '+1234567890',
      type: 'adult',
    },
  ],
};

export const fallbackEvidence: PersistedOrderEvidence = {
  id: 'ord_fallback_123',
  bookingReference: 'REF123',
  passengers: [
    {
      id: 'pas_1',
      given_name: 'REDACTED',
      family_name: 'REDACTED',
      born_on: 'REDACTED',
      email: 'REDACTED',
      phone_number: 'REDACTED',
      type: 'adult',
    },
  ],
  slices: [
    {
      duration: 'PT2H',
      segments: [
        {
          id: 'seg_1',
          departing_at: '2026-10-01T10:00:00Z',
          arriving_at: '2026-10-01T12:00:00Z',
        },
      ],
    },
  ],
};

export const passengerEnrichment: PassengerEnrichmentInput[] = [
  {
    id: 'pas_1',
    firstName: 'Jane',
    lastName: 'Smith',
    dateOfBirth: '1985-05-20',
    email: 'jane@example.com',
    phoneNumber: '+1987654321',
  },
];

export function parsedRequestBody(index = 0): unknown {
  const body = transport.fetchCalls[index]?.init?.body;
  return typeof body === 'string' ? JSON.parse(body) : undefined;
}

export async function createTestModule(semaphore?: BoundedSemaphore): Promise<TestingModule> {
  const sdk: DuffelSdkDouble = {
    offers: { get: mockOffersGet },
    orders: { get: mockOrdersGet, list: mockOrdersList },
    orderCancellations: {
      create: mockCancellationCreate,
      confirm: mockCancellationConfirm,
      list: mockCancellationsList,
    },
  };
  const providers: Provider[] = [
    DuffelFulfillmentAdapter,
    DuffelOrderAdapter,
    DuffelCancellationService,
    DuffelRecoveryService,
    OrderSnapshotNormalizer,
    DuffelRateBudgetService,
    { provide: DUFFEL_SDK, useValue: sdk },
    {
      provide: DUFFEL_SDK_CONFIGURATION,
      useValue: { token: 'test-token', basePath: 'http://127.0.0.1:4010' },
    },
    { provide: CacheService, useValue: { checkAndIncrement: cacheCheck } },
  ];
  if (semaphore) providers.push({ provide: BoundedSemaphore, useValue: semaphore });
  const moduleRef = await Test.createTestingModule({ providers }).compile();
  testModules.push(moduleRef);
  return moduleRef;
}

beforeEach(async () => {
  mockOffersGet = jest
    .fn<Promise<SdkResponse>, [string, unknown?]>()
    .mockImplementation(async (id: string): Promise<SdkResponse> => {
      boundaryOrder.push('offerLookup');
      return {
        data: {
          id,
          expires_at: '2099-01-01T00:00:00Z',
          passengers: [{ id: 'pas_test_1', type: 'adult' }],
          total_amount: '120.00',
          total_currency: 'GBP',
          available_services: [{ id: 'srv_bag_123', total_amount: '20.00', total_currency: 'GBP' }],
          slices: [
            {
              segments: [
                {
                  origin: { iata_code: 'LHR' },
                  destination: { iata_code: 'JFK' },
                  departing_at: '2026-10-01T10:00:00Z',
                  arriving_at: '2026-10-01T12:00:00Z',
                },
              ],
            },
          ],
        },
      };
    });
  mockOrdersGet = jest
    .fn<Promise<SdkResponse>, [string]>()
    .mockImplementation(async (): Promise<SdkResponse> => {
      boundaryOrder.push('orderGet');
      throw new Error('Duffel order retrieval failed');
    });
  mockOrdersList = jest
    .fn<Promise<SdkListResponse>, [unknown?]>()
    .mockImplementation(async (): Promise<SdkListResponse> => {
      boundaryOrder.push('ordersList');
      return { data: [], meta: { after: null } };
    });
  mockCancellationCreate = jest
    .fn<Promise<SdkResponse>, [{ order_id: string }]>()
    .mockImplementation(async (input: { order_id: string }): Promise<SdkResponse> => {
      boundaryOrder.push('cancelQuote');
      return { data: { id: 'cancel_123', order_id: input?.order_id ?? 'ord_123' } };
    });
  mockCancellationConfirm = jest
    .fn<Promise<SdkResponse>, [string]>()
    .mockImplementation(async (quoteId: string): Promise<SdkResponse> => {
      boundaryOrder.push('cancelConfirm');
      return {
        data: {
          id: quoteId ?? 'cancel_123',
          order_id: 'ord_123',
          confirmed_at: '2026-10-02T10:00:00.000Z',
        },
      };
    });
  mockCancellationsList = jest
    .fn<Promise<SdkListResponse>, [unknown?]>()
    .mockImplementation(async (): Promise<SdkListResponse> => {
      boundaryOrder.push('cancellationsList');
      return { data: [], meta: { after: null } };
    });
  cacheCheck = jest.fn().mockResolvedValue({ allowed: true, storeError: false });
  transport.fetchResponseBody = { data: rawDuffelOrder };
  fetchResponseStatus = 201;
  transport.fetchError = undefined;
  transport.fetchCalls = [];
  boundaryOrder = [];
  jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
    boundaryOrder.push('orderPost');
    transport.fetchCalls.push({ input, init });
    if (transport.fetchError !== undefined) throw transport.fetchError;
    let bodyToReturn = transport.fetchResponseBody;
    if (isRecord(bodyToReturn) && isRecord(bodyToReturn.data)) {
      const dataRec = bodyToReturn.data;
      if (dataRec.total_amount !== null && dataRec.total_amount !== '0.01') {
        let sentAmount: string | undefined;
        let sentCurrency: string | undefined;
        try {
          const reqBody = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
          if (
            isRecord(reqBody) &&
            isRecord(reqBody.data) &&
            Array.isArray(reqBody.data.payments) &&
            isRecord(reqBody.data.payments[0])
          ) {
            const firstPayment = reqBody.data.payments[0];
            if (typeof firstPayment.amount === 'string') {
              sentAmount = firstPayment.amount;
            }
            if (typeof firstPayment.currency === 'string') {
              sentCurrency = firstPayment.currency;
            }
          }
        } catch {}
        if (sentAmount !== undefined && sentCurrency !== undefined) {
          bodyToReturn = {
            ...bodyToReturn,
            data: {
              ...dataRec,
              total_amount: sentAmount,
              total_currency: sentCurrency,
            },
          };
        }
      }
    }
    return new Response(JSON.stringify(bodyToReturn), {
      status: fetchResponseStatus,
      headers: { 'Content-Type': 'application/json' },
    });
  });
  mockControl = {
    beforeInvoke: jest.fn().mockResolvedValue(undefined),
  };

  const moduleRef = await createTestModule();
  adapter = moduleRef.get(DuffelFulfillmentAdapter);
});

afterEach(async () => {
  jest.restoreAllMocks();
  await Promise.all(testModules.map((moduleRef) => moduleRef.close()));
  testModules = [];
});
