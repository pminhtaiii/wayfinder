import {
  AdmissionQueueFullException,
  AdmissionTimeoutException,
  BoundedSemaphore,
} from '@/payment-fulfillment/utils/bounded-semaphore';
import { PassengerEnrichmentInput, PortInvocationControl } from '@/payment-fulfillment/ports';
import { DuffelFulfillmentAdapter } from './duffel-fulfillment.adapter';
import {
  adapter,
  mockCancellationCreate,
  mockControl,
  createTestModule,
} from '../../../test/fulfillment-harness/duffel-fulfillment-harness';

describe('DuffelFulfillmentAdapter', () => {
  describe('BoundedSemaphore admission control', () => {
    it('rejects with AdmissionQueueFullException on queue overflow and does not invoke beforeInvoke or SDK', async () => {
      // Create adapter with tiny semaphore: activeLimit = 1, queueLimit = 1, timeoutMs = 2000
      const tightSemaphore = new BoundedSemaphore(1, 1, 2000);
      const tightAdapter = (await createTestModule(tightSemaphore)).get(DuffelFulfillmentAdapter);

      let releaseTask1: (() => void) | undefined;
      const task1Promise = new Promise<void>((resolve) => {
        releaseTask1 = resolve;
      });

      // Call 1 occupies active permit
      mockControl.beforeInvoke = jest.fn().mockImplementation(() => task1Promise);
      const call1 = tightAdapter.cancelOrder('ord_1', mockControl);

      // Give event loop tick so call 1 acquires permit and awaits beforeInvoke
      for (let i = 0; i < 20; i++) await Promise.resolve();
      expect(tightAdapter.semaphore.activeCount).toBe(1);

      // Call 2 queues up
      const call2Control: PortInvocationControl = { beforeInvoke: jest.fn() };
      const call2 = tightAdapter.cancelOrder('ord_2', call2Control);
      expect(tightAdapter.semaphore.waitingCount).toBe(1);

      // Call 3 exceeds queue limit and rejects immediately
      const call3Control: PortInvocationControl = { beforeInvoke: jest.fn() };
      await expect(tightAdapter.cancelOrder('ord_3', call3Control)).rejects.toThrow(
        AdmissionQueueFullException,
      );

      expect(call3Control.beforeInvoke).not.toHaveBeenCalled();
      expect(mockCancellationCreate).not.toHaveBeenCalled();

      // Clean up Call 1 and Call 2
      if (!releaseTask1) throw new Error('Expected the first task to hold its permit.');
      releaseTask1();
      await call1;
      await call2;
      expect(tightAdapter.semaphore.activeCount).toBe(0);
    });

    it('rejects with AdmissionTimeoutException on admission timeout and does not invoke beforeInvoke or SDK', async () => {
      const timeoutSemaphore = new BoundedSemaphore(1, 2, 50); // 50ms timeout
      const timeoutAdapter = (await createTestModule(timeoutSemaphore)).get(
        DuffelFulfillmentAdapter,
      );

      let releaseTask1: (() => void) | undefined;
      const task1Promise = new Promise<void>((resolve) => {
        releaseTask1 = resolve;
      });

      mockControl.beforeInvoke = jest.fn().mockImplementation(() => task1Promise);
      const call1 = timeoutAdapter.cancelOrder('ord_1', mockControl);

      for (let i = 0; i < 20; i++) await Promise.resolve();
      expect(timeoutAdapter.semaphore.activeCount).toBe(1);

      // Call 2 queues up and will time out after 50ms
      const call2Control: PortInvocationControl = { beforeInvoke: jest.fn() };
      const call2 = timeoutAdapter.cancelOrder('ord_2', call2Control);

      await expect(call2).rejects.toThrow(AdmissionTimeoutException);
      expect(call2Control.beforeInvoke).not.toHaveBeenCalled();
      expect(mockCancellationCreate).not.toHaveBeenCalled();

      // Clean up Call 1
      if (!releaseTask1) throw new Error('Expected the first task to hold its permit.');
      releaseTask1();
      await call1;
      expect(timeoutAdapter.semaphore.activeCount).toBe(0);
    });
  });

  describe('Privacy helpers: redactDuffelOrder and enrichRedactedDuffelOrder', () => {
    it('redactDuffelOrder redacts passenger PII while preserving ID and structure', () => {
      const order = {
        id: 'ord_privacy_123',
        booking_reference: 'XYZ987',
        private_provider_payload: 'must-not-persist',
        passengers: [
          {
            id: 'pas_1',
            given_name: 'John',
            family_name: 'Doe',
            born_on: '1990-01-01',
            email: 'john@example.com',
            phone_number: '+1234567890',
          },
          {
            id: 'pas_2',
            given_name: 'Jane',
            family_name: 'Doe',
            born_on: '1992-02-02',
            email: 'jane@example.com',
            phone_number: '+1234567891',
          },
        ],
      };

      const redacted = adapter.redactDuffelOrder(order);

      expect(redacted.id).toBe('ord_privacy_123');
      expect(redacted.bookingReference).toBe('XYZ987');
      const passengers = redacted.passengers ?? [];
      const p1 = passengers[0];
      const p2 = passengers[1];
      expect(p1?.email).toBe('REDACTED');
      expect(p1?.born_on).toBe('REDACTED');
      expect(p1?.given_name).toBe('REDACTED');
      expect(p1?.family_name).toBe('REDACTED');
      expect(p1?.phone_number).toBe('REDACTED');
      expect(p2?.email).toBe('REDACTED');
      expect(p2?.born_on).toBe('REDACTED');
      expect(p2?.given_name).toBe('REDACTED');
      expect(p2?.family_name).toBe('REDACTED');
      expect(p2?.phone_number).toBe('REDACTED');
      expect(redacted).not.toHaveProperty('private_provider_payload');
      expect(Object.keys(redacted).sort()).toEqual(
        ['bookingReference', 'booking_reference', 'id', 'passengers'].sort(),
      );
    });

    it('enrichRedactedDuffelOrder restores passenger PII matching by id or index', () => {
      const redactedOrder = {
        id: 'ord_privacy_123',
        booking_reference: 'XYZ987',
        passengers: [
          {
            id: 'pas_1',
            given_name: 'REDACTED',
            family_name: 'REDACTED',
            born_on: 'REDACTED',
            email: 'REDACTED',
            phone_number: 'REDACTED',
          },
          {
            id: 'pas_unknown_id',
            given_name: 'REDACTED',
            family_name: 'REDACTED',
            born_on: 'REDACTED',
            email: 'REDACTED',
            phone_number: 'REDACTED',
          },
        ],
      };

      const passengerEnrichment: PassengerEnrichmentInput[] = [
        {
          id: 'pas_1',
          firstName: 'Alice',
          lastName: 'Wonderland',
          dateOfBirth: '1995-03-15',
          email: 'alice@example.com',
          phoneNumber: '+1112223333',
        },
        {
          // Matched by index 1
          firstName: 'Bob',
          lastName: 'Builder',
          dateOfBirth: '1988-08-08',
          phoneNumber: '+4445556666',
        },
      ];

      const enriched = adapter.enrichRedactedDuffelOrder(
        redactedOrder,
        passengerEnrichment,
        'primary@example.com',
      );

      expect(enriched).toMatchObject({
        passengers: [
          {
            given_name: 'Alice',
            family_name: 'Wonderland',
            born_on: '1995-03-15',
            email: 'alice@example.com',
            phone_number: '+1112223333',
          },
          {
            given_name: 'Bob',
            family_name: 'Builder',
            born_on: '1988-08-08',
            phone_number: '+4445556666',
          },
        ],
      });
    });

    it('redactDuffelOrder strictly strips identity documents, passports, and non-allowlisted PII fields while redacting emails and phone numbers', () => {
      const orderWithSensitivePii: Record<string, unknown> = {
        id: 'ord_privacy_passport_123',
        booking_reference: 'XYZ987',
        passengers: [
          {
            id: 'pas_1',
            given_name: 'John',
            family_name: 'Doe',
            born_on: '1990-01-01',
            email: 'john@example.com',
            phone_number: '+1234567890',
            passport_number: 'AB1234567',
            passport_expiry: '2030-01-01',
            identity_documents: [
              {
                unique_identifier: 'AB1234567',
                type: 'passport',
                issuing_country_code: 'US',
                expires_on: '2030-01-01',
              },
            ],
            emergency_contact: {
              name: 'Jane Doe',
              phone_number: '+1987654321',
            },
            loyalty_programme_accounts: [
              {
                airline_iata_code: 'BA',
                account_number: 'BA987654',
              },
            ],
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
                operating_carrier: { iata_code: 'BA', name: 'British Airways' },
                marketing_carrier: { iata_code: 'BA', name: 'British Airways' },
                marketing_carrier_flight_number: '123',
                passengers: [
                  {
                    cabin_class: 'economy',
                    seat_number: '12A',
                    passenger_id: 'pas_1',
                  },
                ],
              },
            ],
          },
        ],
      };

      const redacted = adapter.redactDuffelOrder(orderWithSensitivePii);

      expect(redacted.id).toBe('ord_privacy_passport_123');
      expect(redacted.bookingReference).toBe('XYZ987');
      expect(redacted.booking_reference).toBe('XYZ987');

      const passengers = redacted.passengers ?? [];
      expect(passengers).toHaveLength(1);
      const p1 = passengers[0];

      // Assert PII is strictly redacted
      expect(p1.id).toBe('pas_1');
      expect(p1.email).toBe('REDACTED');
      expect(p1.phone_number).toBe('REDACTED');
      expect(p1.born_on).toBe('REDACTED');
      expect(p1.given_name).toBe('REDACTED');
      expect(p1.family_name).toBe('REDACTED');

      // Assert non-allowlisted PII fields (passports, emergency contacts, loyalty) are completely absent
      expect(p1).not.toHaveProperty('passport_number');
      expect(p1).not.toHaveProperty('passport_expiry');
      expect(p1).not.toHaveProperty('identity_documents');
      expect(p1).not.toHaveProperty('emergency_contact');
      expect(p1).not.toHaveProperty('loyalty_programme_accounts');

      // Assert segment passenger data only keeps cabin_class and strips seat/passenger PII
      const segmentPassenger = redacted.slices?.[0]?.segments?.[0]?.passengers?.[0];
      expect(segmentPassenger?.cabin_class).toBe('economy');
      expect(segmentPassenger).not.toHaveProperty('seat_number');
      expect(segmentPassenger).not.toHaveProperty('passenger_id');

      // JSON serialization does not contain sensitive raw strings anywhere
      const serialized = JSON.stringify(redacted);
      expect(serialized).not.toContain('AB1234567');
      expect(serialized).not.toContain('john@example.com');
      expect(serialized).not.toContain('+1234567890');
      expect(serialized).not.toContain('+1987654321');
    });

    it('redactDuffelOrder preserves null fields when optional PII values are explicitly null', () => {
      const orderWithNullPii = {
        id: 'ord_privacy_null_123',
        booking_reference: 'XYZ987',
        passengers: [
          {
            id: 'pas_null',
            given_name: null,
            family_name: null,
            born_on: null,
            email: null,
            phone_number: null,
          },
        ],
      };

      const redacted = adapter.redactDuffelOrder(orderWithNullPii);
      const p = redacted.passengers?.[0];
      expect(p?.email).toBeNull();
      expect(p?.phone_number).toBeNull();
      expect(p?.given_name).toBeNull();
      expect(p?.family_name).toBeNull();
      expect(p?.born_on).toBeNull();
    });
  });
});
