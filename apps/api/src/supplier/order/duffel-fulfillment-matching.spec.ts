import { SupplierCandidateDiscoveryCriteria } from '@/payment-fulfillment/ports';
import {
  adapter,
  mockOrdersList,
  mockControl,
  rawDuffelOrder,
} from '../../../test/fulfillment-harness/duffel-fulfillment-harness';

describe('DuffelFulfillmentAdapter', () => {
  describe('discoverCandidates', () => {
    it('does not classify candidate as SINGLE_MATCHED when candidate lacks offer, payment, or itinerary linkage', async (): Promise<void> => {
      const incompleteCandidate = {
        id: 'ord_probe_candidate',
        metadata: { bookingIntentId: 'intent_probe' },
        passengers: [
          {
            id: 'pas_candidate',
            given_name: 'Jane',
            family_name: 'Doe',
            born_on: '1990-01-01',
          },
        ],
      };

      mockOrdersList.mockResolvedValueOnce({
        data: [incompleteCandidate],
        meta: { after: null },
      });

      const criteria: SupplierCandidateDiscoveryCriteria = {
        bookingIntentId: 'intent_probe',
      };

      const result = await adapter.discoverCandidates(criteria, mockControl);

      expect(result.outcome).toBe('UNRESOLVED');
      expect(result.matchStatus).toBe('UNLINKED_CANDIDATES');
    });

    it('date alone missing itinerary/account/environment/offer cannot prove match and yields UNLINKED_CANDIDATES', async (): Promise<void> => {
      const orderData = {
        id: 'ord_candidate_complete',
        offer_id: 'off_probe',
        metadata: { bookingIntentId: 'intent_probe', paymentId: 'payment_probe' },
        passengers: [
          {
            id: 'p',
            given_name: 'Jane',
            family_name: 'Doe',
            born_on: '1990-01-01',
            type: 'adult',
          },
        ],
        slices: [
          {
            segments: [
              {
                origin: { iata_code: 'SYD' },
                destination: { iata_code: 'MEL' },
                departing_at: '2026-11-01T10:00:00Z',
              },
            ],
          },
        ],
      };
      mockOrdersList.mockResolvedValueOnce({
        data: [orderData],
        meta: { after: null },
      });
      const criteria: SupplierCandidateDiscoveryCriteria = {
        bookingIntentId: 'intent_probe',
        paymentId: 'payment_probe',
        expectedDepartureDate: '2026-11-01',
        expectedPassengers: [
          { givenName: 'Jane', familyName: 'Doe', dateOfBirth: '1990-01-01', type: 'adult' },
        ],
      };
      const result = await adapter.discoverCandidates(criteria, mockControl);
      expect(result.matchStatus).toBe('UNLINKED_CANDIDATES');
    });

    it('incomplete criteria (missing offer, itinerary, environment, account) cannot prove match and yields UNLINKED_CANDIDATES', async (): Promise<void> => {
      const orderData = {
        ...rawDuffelOrder,
        id: 'ord_discovered_1',
        booking_reference: 'DISC1',
        created_at: '2026-10-01T10:00:00Z',
        metadata: { bookingIntentId: 'intent_disc_1', paymentId: 'pay_disc_1' },
        total_amount: '160.00',
        total_currency: 'GBP',
        payment_status: { awaiting_payment: false },
      };

      mockOrdersList.mockResolvedValueOnce({
        data: [orderData],
        meta: { after: null },
      });

      // Incomplete criteria missing offerId, expectedItinerary, supplierEnvironment, supplierAccountId
      const criteria: SupplierCandidateDiscoveryCriteria = {
        bookingIntentId: 'intent_disc_1',
        paymentId: 'pay_disc_1',
        expectedDepartureDate: '2026-10-01T10:00:00Z',
        expectedPassengers: [
          {
            givenName: 'John',
            familyName: 'Doe',
            dateOfBirth: '1990-01-01',
            type: 'adult',
          },
        ],
      };

      const result = await adapter.discoverCandidates(criteria, mockControl);

      expect(result.outcome).toBe('UNRESOLVED');
      expect(result.matchStatus).toBe('UNLINKED_CANDIDATES');
    });

    it('discovers single matched candidate when all criteria (intent, payment, offer, environment, account, complete passengers, complete itinerary) match positively', async (): Promise<void> => {
      const orderData = {
        ...rawDuffelOrder,
        id: 'ord_discovered_1',
        offer_id: 'off_test_123',
        booking_reference: 'DISC1',
        created_at: '2026-10-01T10:00:00Z',
        live_mode: false,
        supplier_account_id: 'acc_test_123',
        metadata: { bookingIntentId: 'intent_disc_1', paymentId: 'pay_disc_1' },
        total_amount: '160.00',
        total_currency: 'GBP',
        payment_status: { awaiting_payment: false },
      };

      mockOrdersList.mockResolvedValueOnce({
        data: [orderData],
        meta: { after: null },
      });

      const criteria: SupplierCandidateDiscoveryCriteria = {
        bookingIntentId: 'intent_disc_1',
        paymentId: 'pay_disc_1',
        offerId: 'off_test_123',
        supplierEnvironment: 'test',
        supplierAccountId: 'acc_test_123',
        expectedDepartureDate: '2026-10-01T10:00:00Z',
        expectedItinerary: [
          {
            originIata: 'LHR',
            destinationIata: 'JFK',
            departureDate: '2026-10-01T10:00:00Z',
            arrivalDate: '2026-10-01T12:00:00Z',
          },
        ],
        expectedPassengers: [
          {
            givenName: 'John',
            familyName: 'Doe',
            dateOfBirth: '1990-01-01',
            type: 'adult',
          },
        ],
      };

      const result = await adapter.discoverCandidates(criteria, mockControl);

      expect(result.outcome).toBe('UNRESOLVED');
      expect(result.matchStatus).toBe('SINGLE_MATCHED');
      expect(result.candidates).toHaveLength(1);
      expect(result.candidates[0]?.orderId).toBe('ord_discovered_1');
      expect(result.candidates[0]?.linkage?.bookingIntentMatched).toBe(true);
      expect(result.candidates[0]?.linkage?.supplierEnvironmentMatched).toBe(true);
      expect(result.candidates[0]?.linkage?.supplierAccountMatched).toBe(true);

      mockOrdersList.mockResolvedValueOnce({
        data: [{ ...orderData, id: 'ord_unrelated', metadata: {} }, orderData],
        meta: { after: null },
      });
      const mixed = await adapter.discoverCandidates(criteria, mockControl);
      expect(mixed).toMatchObject({
        matchStatus: 'SINGLE_MATCHED',
        matchedOrderId: 'ord_discovered_1',
        outcome: 'UNRESOLVED',
      });
    });

    it('rejects duplicate passenger match when candidate has only one matching passenger record (one-to-one bijection)', async (): Promise<void> => {
      const orderData = {
        ...rawDuffelOrder,
        id: 'ord_discovered_dup',
        offer_id: 'off_test_123',
        live_mode: false,
        supplier_account_id: 'acc_test_123',
        metadata: { bookingIntentId: 'intent_dup', paymentId: 'pay_dup' },
        payment_status: { awaiting_payment: false },
        passengers: [
          {
            id: 'pas_test_1',
            given_name: 'John',
            family_name: 'Doe',
            born_on: '1990-01-01',
            type: 'adult',
          },
        ],
      };

      mockOrdersList.mockResolvedValueOnce({
        data: [orderData],
        meta: { after: null },
      });

      // Caller expects TWO identical passengers, but candidate only has ONE
      const criteria: SupplierCandidateDiscoveryCriteria = {
        bookingIntentId: 'intent_dup',
        paymentId: 'pay_dup',
        offerId: 'off_test_123',
        supplierEnvironment: 'test',
        supplierAccountId: 'acc_test_123',
        expectedItinerary: [
          {
            originIata: 'LHR',
            destinationIata: 'JFK',
            departureDate: '2026-10-01T10:00:00Z',
            arrivalDate: '2026-10-01T12:00:00Z',
          },
        ],
        expectedPassengers: [
          { givenName: 'John', familyName: 'Doe', dateOfBirth: '1990-01-01', type: 'adult' },
          { givenName: 'John', familyName: 'Doe', dateOfBirth: '1990-01-01', type: 'adult' },
        ],
      };

      const result = await adapter.discoverCandidates(criteria, mockControl);

      expect(result.matchStatus).toBe('UNLINKED_CANDIDATES');
    });

    it('empty expected itinerary leg yields UNLINKED_CANDIDATES', async (): Promise<void> => {
      const orderData = {
        ...rawDuffelOrder,
        id: 'ord_empty_leg',
        offer_id: 'off_test_123',
        live_mode: false,
        supplier_account_id: 'acc_test_123',
        metadata: { bookingIntentId: 'intent_empty', paymentId: 'pay_empty' },
        payment_status: { awaiting_payment: false },
      };
      mockOrdersList.mockResolvedValueOnce({
        data: [orderData],
        meta: { after: null },
      });
      const criteria: SupplierCandidateDiscoveryCriteria = {
        bookingIntentId: 'intent_empty',
        paymentId: 'pay_empty',
        offerId: 'off_test_123',
        supplierEnvironment: 'test',
        supplierAccountId: 'acc_test_123',
        expectedPassengers: [
          { givenName: 'John', familyName: 'Doe', dateOfBirth: '1990-01-01', type: 'adult' },
        ],
        expectedItinerary: [{}],
      };
      const result = await adapter.discoverCandidates(criteria, mockControl);
      expect(result.matchStatus).toBe('UNLINKED_CANDIDATES');
    });

    it('wrong departure time or missing actual arrival yields UNLINKED_CANDIDATES', async (): Promise<void> => {
      const orderData = {
        ...rawDuffelOrder,
        id: 'ord_wrong_time',
        offer_id: 'off_test_123',
        live_mode: false,
        supplier_account_id: 'acc_test_123',
        metadata: { bookingIntentId: 'intent_time', paymentId: 'pay_time' },
        payment_status: { awaiting_payment: false },
      };
      mockOrdersList.mockResolvedValueOnce({
        data: [orderData],
        meta: { after: null },
      });
      const criteria: SupplierCandidateDiscoveryCriteria = {
        bookingIntentId: 'intent_time',
        paymentId: 'pay_time',
        offerId: 'off_test_123',
        supplierEnvironment: 'test',
        supplierAccountId: 'acc_test_123',
        expectedPassengers: [
          { givenName: 'John', familyName: 'Doe', dateOfBirth: '1990-01-01', type: 'adult' },
        ],
        expectedItinerary: [
          {
            originIata: 'LHR',
            destinationIata: 'JFK',
            departureDate: '2026-10-01T22:00:00Z',
            arrivalDate: '2026-10-01T23:00:00Z',
          },
        ],
      };
      const result = await adapter.discoverCandidates(criteria, mockControl);
      expect(result.matchStatus).toBe('UNLINKED_CANDIDATES');
    });
  });
});
