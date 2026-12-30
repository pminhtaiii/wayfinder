import { SupplierCandidateDiscoveryCriteria } from '@/payment-fulfillment/ports';
import {
  adapter,
  mockOrdersList,
  mockControl,
  rawDuffelOrder,
} from '../../../test/fulfillment-harness/duffel-fulfillment-harness';

describe('DuffelFulfillmentAdapter', () => {
  describe('discoverCandidates', () => {
    it('rejects duplicate passenger match when candidate has equal cardinality but distinct identities (one-to-one bijection)', async (): Promise<void> => {
      const orderData = {
        ...rawDuffelOrder,
        id: 'ord_equal_card_dup',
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
          {
            id: 'pas_test_2',
            given_name: 'Jane',
            family_name: 'Smith',
            born_on: '1992-02-02',
            type: 'adult',
          },
        ],
      };

      mockOrdersList.mockResolvedValueOnce({
        data: [orderData],
        meta: { after: null },
      });

      // 2 expected passengers (both John Doe), candidate has 2 passengers (John Doe + Jane Smith)
      // Equal cardinality (2 vs 2), but cannot match without reusing John Doe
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

    it('rejects candidate when expected passenger provider ID mismatches candidate passenger ID', async (): Promise<void> => {
      const orderData = {
        ...rawDuffelOrder,
        id: 'ord_provider_id_mismatch',
        offer_id: 'off_test_123',
        live_mode: false,
        supplier_account_id: 'acc_test_123',
        metadata: { bookingIntentId: 'intent_pid', paymentId: 'pay_pid' },
        payment_status: { awaiting_payment: false },
        passengers: [
          {
            id: 'pas_supplier_actual',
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

      const criteria: SupplierCandidateDiscoveryCriteria = {
        bookingIntentId: 'intent_pid',
        paymentId: 'pay_pid',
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
          {
            passengerId: 'pas_supplier_expected_different',
            givenName: 'John',
            familyName: 'Doe',
            dateOfBirth: '1990-01-01',
            type: 'adult',
          },
        ],
      };

      const result = await adapter.discoverCandidates(criteria, mockControl);
      expect(result.matchStatus).toBe('UNLINKED_CANDIDATES');
    });

    it('preserves slice boundaries and rejects candidate when slice layout differs even if flat segments match', async (): Promise<void> => {
      const orderData = {
        ...rawDuffelOrder,
        id: 'ord_discovered_slices',
        offer_id: 'off_test_123',
        live_mode: false,
        supplier_account_id: 'acc_test_123',
        metadata: { bookingIntentId: 'intent_slices', paymentId: 'pay_slices' },
        payment_status: { awaiting_payment: false },
        slices: [
          {
            segments: [
              {
                origin: { iata_code: 'LHR' },
                destination: { iata_code: 'JFK' },
                departing_at: '2026-10-01T10:00:00Z',
              },
            ],
          },
          {
            segments: [
              {
                origin: { iata_code: 'JFK' },
                destination: { iata_code: 'LAX' },
                departing_at: '2026-10-02T10:00:00Z',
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
        bookingIntentId: 'intent_slices',
        paymentId: 'pay_slices',
        offerId: 'off_test_123',
        supplierEnvironment: 'test',
        supplierAccountId: 'acc_test_123',
        expectedSlices: [
          {
            segments: [
              { originIata: 'LHR', destinationIata: 'JFK', departureDate: '2026-10-01' },
              { originIata: 'JFK', destinationIata: 'LAX', departureDate: '2026-10-02' },
            ],
          },
        ],
        expectedPassengers: [
          { givenName: 'John', familyName: 'Doe', dateOfBirth: '1990-01-01', type: 'adult' },
        ],
      };

      const result = await adapter.discoverCandidates(criteria, mockControl);

      expect(result.matchStatus).toBe('UNLINKED_CANDIDATES');
    });

    it.each([
      ['offerId', { offerId: undefined }],
      ['paymentId', { paymentId: undefined }],
      ['supplierEnvironment', { supplierEnvironment: undefined }],
      ['supplierAccountId', { supplierAccountId: undefined }],
      ['itinerary', { expectedItinerary: undefined, expectedSlices: undefined }],
    ])(
      'missing %s criterion yields UNLINKED_CANDIDATES',
      async (
        _name: string,
        omission: Partial<SupplierCandidateDiscoveryCriteria>,
      ): Promise<void> => {
        const orderData = {
          ...rawDuffelOrder,
          id: 'ord_omission',
          offer_id: 'off_test_123',
          live_mode: false,
          supplier_account_id: 'acc_test_123',
          metadata: { bookingIntentId: 'intent_omission', paymentId: 'pay_omission' },
          payment_status: { awaiting_payment: false },
        };

        mockOrdersList.mockResolvedValueOnce({
          data: [orderData],
          meta: { after: null },
        });

        const completeCriteria: SupplierCandidateDiscoveryCriteria = {
          bookingIntentId: 'intent_omission',
          paymentId: 'pay_omission',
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
          ],
        };

        const criteria: SupplierCandidateDiscoveryCriteria = { ...completeCriteria, ...omission };
        const result = await adapter.discoverCandidates(criteria, mockControl);
        expect(result.matchStatus).toBe('UNLINKED_CANDIDATES');
      },
    );

    it('classifies multiple matching candidates as MULTIPLE_AMBIGUOUS and UNRESOLVED', async (): Promise<void> => {
      const candidate1 = {
        ...rawDuffelOrder,
        id: 'ord_disc_1',
        offer_id: 'off_test_123',
        live_mode: false,
        supplier_account_id: 'acc_test_123',
        metadata: { bookingIntentId: 'intent_ambig_1', paymentId: 'pay_ambig_1' },
        payment_status: { awaiting_payment: false },
      };
      const candidate2 = {
        ...rawDuffelOrder,
        id: 'ord_disc_2',
        offer_id: 'off_test_123',
        live_mode: false,
        supplier_account_id: 'acc_test_123',
        metadata: { bookingIntentId: 'intent_ambig_1', paymentId: 'pay_ambig_1' },
        payment_status: { awaiting_payment: false },
      };

      mockOrdersList.mockResolvedValueOnce({
        data: [candidate1, candidate2],
        meta: { after: null },
      });

      const criteria: SupplierCandidateDiscoveryCriteria = {
        bookingIntentId: 'intent_ambig_1',
        paymentId: 'pay_ambig_1',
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
      expect(result.matchStatus).toBe('MULTIPLE_AMBIGUOUS');
      expect(result.candidates).toHaveLength(2);
    });

    it('classifies unlinked candidates as UNLINKED_CANDIDATES and UNRESOLVED', async (): Promise<void> => {
      const candidate1 = {
        ...rawDuffelOrder,
        id: 'ord_disc_unlinked',
        metadata: { bookingIntentId: 'other_intent_999' },
      };

      mockOrdersList.mockResolvedValueOnce({
        data: [candidate1],
        meta: { after: null },
      });

      const criteria: SupplierCandidateDiscoveryCriteria = {
        bookingIntentId: 'my_intent_123',
      };

      const result = await adapter.discoverCandidates(criteria, mockControl);

      expect(result.outcome).toBe('UNRESOLVED');
      expect(result.matchStatus).toBe('UNLINKED_CANDIDATES');
    });
  });
});
