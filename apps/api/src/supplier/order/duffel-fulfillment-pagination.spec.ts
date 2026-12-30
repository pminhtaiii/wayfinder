import { SupplierCandidateDiscoveryCriteria } from '@/payment-fulfillment/ports';
import { HttpException, HttpStatus } from '@nestjs/common';
import {
  adapter,
  mockOrdersList,
  mockControl,
  rawDuffelOrder,
} from '../../../test/fulfillment-harness/duffel-fulfillment-harness';

describe('DuffelFulfillmentAdapter', () => {
  describe('discoverCandidates', () => {
    it('classifies empty discovery as NONE and UNRESOLVED', async (): Promise<void> => {
      mockOrdersList.mockResolvedValueOnce({
        data: [],
        meta: { after: null },
      });

      const criteria: SupplierCandidateDiscoveryCriteria = {
        bookingIntentId: 'my_intent_123',
      };

      const result = await adapter.discoverCandidates(criteria, mockControl);

      expect(result.outcome).toBe('UNRESOLVED');
      expect(result.matchStatus).toBe('NONE');
      expect(result.candidates).toHaveLength(0);
    });

    it('classifies upstream discovery error as PROVIDER_UNAVAILABLE and UNRESOLVED', async (): Promise<void> => {
      mockOrdersList.mockRejectedValueOnce(
        new HttpException('Upstream error', HttpStatus.BAD_GATEWAY),
      );

      const criteria: SupplierCandidateDiscoveryCriteria = {
        bookingIntentId: 'my_intent_123',
      };

      const result = await adapter.discoverCandidates(criteria, mockControl);

      expect(result.outcome).toBe('UNRESOLVED');
      expect(result.matchStatus).toBe('PROVIDER_UNAVAILABLE');
    });

    it('never flags missing supplier account or environment as true match', async (): Promise<void> => {
      const candidateWithoutEnv = {
        ...rawDuffelOrder,
        id: 'ord_no_env',
        metadata: { bookingIntentId: 'intent_123' },
        // live_mode is absent, owner is absent
      };

      mockOrdersList.mockResolvedValueOnce({
        data: [candidateWithoutEnv],
        meta: { after: null },
      });

      const criteria: SupplierCandidateDiscoveryCriteria = {
        bookingIntentId: 'intent_123',
        supplierAccountId: 'acc_expected_1',
        supplierEnvironment: 'production',
      };

      const result = await adapter.discoverCandidates(criteria, mockControl);

      const linkage = result.candidates[0]?.linkage;
      expect(linkage?.supplierAccountMatched).toBeUndefined();
      expect(linkage?.supplierEnvironmentMatched).toBeUndefined();
    });

    it('supports multi-page traversal when candidate is on page 2', async (): Promise<void> => {
      const page1Order = {
        ...rawDuffelOrder,
        id: 'ord_p1_1',
        metadata: { bookingIntentId: 'other_intent_p1' },
      };
      const page2Order = {
        ...rawDuffelOrder,
        id: 'ord_p2_1',
        offer_id: 'off_test_123',
        live_mode: false,
        supplier_account_id: 'acc_test_123',
        metadata: { bookingIntentId: 'target_intent_p2', paymentId: 'pay_123' },
        payment_status: { awaiting_payment: false },
      };

      mockOrdersList
        .mockResolvedValueOnce({ data: [page1Order], meta: { after: 'cursor_p2' } })
        .mockResolvedValueOnce({ data: [page2Order], meta: { after: null } });

      const criteria: SupplierCandidateDiscoveryCriteria = {
        bookingIntentId: 'target_intent_p2',
        paymentId: 'pay_123',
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

      expect(mockOrdersList).toHaveBeenCalledTimes(2);
      expect(result.matchStatus).toBe('SINGLE_MATCHED');
      expect(
        result.candidates.find((c: { orderId: string }): boolean => c.orderId === 'ord_p2_1'),
      ).toBeDefined();
    });

    it('strips contact email and phone number from candidate evidence while retaining passenger names and DOB', async (): Promise<void> => {
      const orderData = {
        ...rawDuffelOrder,
        id: 'ord_pii_1',
        metadata: { bookingIntentId: 'intent_pii_1' },
        passengers: [
          {
            id: 'pas_1',
            given_name: 'Alice',
            family_name: 'Smith',
            born_on: '1990-01-01',
            email: 'alice@secret.com',
            phone_number: '+1234567890',
          },
        ],
      };
      mockOrdersList.mockResolvedValueOnce({
        data: [orderData],
        meta: { after: null },
      });

      const result = await adapter.discoverCandidates(
        { bookingIntentId: 'intent_pii_1' },
        mockControl,
      );

      const candidate = result.candidates[0];
      expect(candidate?.passengers?.[0]?.given_name).toBe('Alice');
      expect(candidate?.passengers?.[0]?.email).toBe('REDACTED');
      expect(candidate?.passengers?.[0]?.phone_number).toBe('REDACTED');
    });

    it('classifies repeated cursor loop as truncated resulting in MULTIPLE_AMBIGUOUS instead of SINGLE_MATCHED', async (): Promise<void> => {
      const orderData = {
        ...rawDuffelOrder,
        id: 'ord_loop_1',
        offer_id: 'off_test_123',
        live_mode: false,
        supplier_account_id: 'acc_test_123',
        metadata: { bookingIntentId: 'intent_loop_1', paymentId: 'pay_loop_1' },
        payment_status: { awaiting_payment: false },
      };
      mockOrdersList
        .mockResolvedValueOnce({ data: [orderData], meta: { after: 'cursor_repeat' } })
        .mockResolvedValueOnce({ data: [], meta: { after: 'cursor_repeat' } });

      const result = await adapter.discoverCandidates(
        {
          bookingIntentId: 'intent_loop_1',
          paymentId: 'pay_loop_1',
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
        },
        mockControl,
      );

      expect(result.matchStatus).toBe('MULTIPLE_AMBIGUOUS');
    });

    it('does not classify candidate as SINGLE_MATCHED when knownOrderIds criteria is not satisfied', async (): Promise<void> => {
      const orderData = {
        ...rawDuffelOrder,
        id: 'ord_unknown_999',
        metadata: { bookingIntentId: 'intent_known_1' },
        payment_status: { awaiting_payment: false },
      };
      mockOrdersList.mockResolvedValueOnce({
        data: [orderData],
        meta: { after: null },
      });

      const result = await adapter.discoverCandidates(
        {
          bookingIntentId: 'intent_known_1',
          knownOrderIds: ['ord_approved_111'],
        },
        mockControl,
      );

      expect(result.matchStatus).toBe('UNLINKED_CANDIDATES');
    });

    it('does not classify candidate as SINGLE_MATCHED when candidate facts are incomplete (empty segment, missing passenger name/type, missing payment)', async (): Promise<void> => {
      const incompleteOrder = {
        id: 'ord_incomplete_cand',
        offer_id: 'off_test_123',
        metadata: { bookingIntentId: 'intent_incomplete' },
        passengers: [{ id: 'p_anonymous', email: 'secret@example.com' }],
        slices: [{ segments: [{}] }],
      };
      mockOrdersList.mockResolvedValueOnce({
        data: [incompleteOrder],
        meta: { after: null },
      });

      const result = await adapter.discoverCandidates(
        { bookingIntentId: 'intent_incomplete' },
        mockControl,
      );

      expect(result.matchStatus).not.toBe('SINGLE_MATCHED');
      expect(result.matchStatus).toBe('UNLINKED_CANDIDATES');
      expect(result.outcome).toBe('UNRESOLVED');
    });

    it('does not classify partial candidate segment seg_unproved and passenger without family_name/DOB as SINGLE_MATCHED', async (): Promise<void> => {
      const partialCandidate = {
        id: 'ord_candidate',
        offer_id: 'off_probe',
        metadata: { bookingIntentId: 'intent_probe' },
        passengers: [{ id: 'p', given_name: 'Jane', type: 'adult', email: 'private@example.test' }],
        slices: [{ segments: [{ id: 'seg_unproved' }] }],
      };
      mockOrdersList.mockResolvedValueOnce({
        data: [partialCandidate],
        meta: { after: null },
      });

      const result = await adapter.discoverCandidates(
        { bookingIntentId: 'intent_probe' },
        mockControl,
      );

      expect(result.matchStatus).not.toBe('SINGLE_MATCHED');
      expect(result.matchStatus).toBe('UNLINKED_CANDIDATES');
      expect(result.outcome).toBe('UNRESOLVED');
    });
  });
});
