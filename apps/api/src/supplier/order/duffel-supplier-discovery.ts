import {
  CandidateMatchStatus,
  NormalizedProviderOutcome,
  ObservationLinkageFacts,
  PersistedOrderPassenger,
  PersistedOrderSegment,
  PersistedOrderSlice,
  PortInvocationControl,
  SupplierCandidateDiscoveryCriteria,
  SupplierCandidateDiscoveryOutcome,
  SupplierDiscoveredCandidate,
} from '@/payment-fulfillment/ports';
import { BoundedSemaphore } from '@/payment-fulfillment/utils/bounded-semaphore';
import { DuffelOrderAdapter } from './duffel-order.adapter';
import {
  isRecord,
  asRecord,
  readString,
  isSupplierControl,
  UnknownRecord,
  buildProvenance,
} from './duffel-supplier-values';
import { toPersistedSlice, toPersistedPassenger } from './duffel-supplier-evidence';

export async function discoverCandidates(
  orderAdapter: DuffelOrderAdapter,
  semaphore: BoundedSemaphore,
  criteria: SupplierCandidateDiscoveryCriteria,
  control?: PortInvocationControl,
): Promise<SupplierCandidateDiscoveryOutcome> {
  const release = await semaphore.acquire();
  try {
    const supplierControl = isSupplierControl(control) ? control : undefined;
    let cursor: string | undefined = undefined;
    const allDiscovered: SupplierDiscoveredCandidate[] = [];
    const seenOrderIds = new Set<string>();
    const seenCursors = new Set<string>();
    const maxPages = 10;
    let pageCount = 0;
    let isTruncated = false;

    while (pageCount < maxPages) {
      pageCount++;
      const currentPage = pageCount;
      const currentCursor = cursor;
      const beforeDispatch = async (): Promise<void> => {
        if (supplierControl?.prepareDispatchAttempt) {
          const attempt = await supplierControl.prepareDispatchAttempt({
            dispatchKind: 'DISCOVERY_PAGE',
            dispatchIndex: currentPage,
            pageCursor: currentCursor,
          });
          if (attempt?.beforeDispatch) {
            await attempt.beforeDispatch();
          }
        }
        await control?.beforeInvoke?.();
      };
      const params: {
        booking_reference?: string;
        offer_id?: string;
        limit?: number;
        after?: string;
      } = {
        limit: 50,
      };
      if (criteria.bookingReference) {
        params.booking_reference = criteria.bookingReference;
      }
      if (criteria.offerId) {
        params.offer_id = criteria.offerId;
      }
      if (cursor) {
        params.after = cursor;
      }
      const pageResult = await orderAdapter.listOrders(params, beforeDispatch);
      const orders = pageResult.data;
      for (const order of orders) {
        if (isRecord(order) && typeof order.id === 'string' && !seenOrderIds.has(order.id)) {
          seenOrderIds.add(order.id);
          const candidate = mapOrderToCandidate(order, criteria);
          allDiscovered.push(candidate);
        }
      }
      if (pageResult.isTerminal) {
        break;
      }
      const nextCursor = pageResult.meta?.after;
      if (!nextCursor) {
        isTruncated = true;
        break;
      }
      if (seenCursors.has(nextCursor)) {
        isTruncated = true;
        break;
      }
      seenCursors.add(nextCursor);
      cursor = nextCursor;
      if (pageCount >= maxPages) {
        isTruncated = true;
        break;
      }
    }

    const matchedCandidates = allDiscovered.filter((c: SupplierDiscoveredCandidate): boolean => {
      if (!c.orderId.trim()) return false;
      if (criteria.bookingReference && criteria.bookingReference !== c.bookingReference) {
        return false;
      }
      // 1. Booking intent & payment status
      if (c.linkage?.bookingIntentMatched !== true) return false;
      if (c.rawStatus === 'awaiting_payment') return false;

      // 2. Offer expectation: criteria must supply offerId, and candidate must match
      if (!criteria.offerId || criteria.offerId.trim().length === 0) return false;
      if (!c.offerId || c.offerId !== criteria.offerId) return false;

      // 3. Payment expectation: caller must provide paymentId, and candidate must match
      if (!criteria.paymentId || criteria.paymentId.trim().length === 0) return false;
      if (!c.linkage?.observedPaymentId || c.linkage.observedPaymentId !== criteria.paymentId) {
        return false;
      }

      // 4. Supplier environment expectation: caller must provide supplierEnvironment, and candidate must match
      if (!criteria.supplierEnvironment || criteria.supplierEnvironment.trim().length === 0) {
        return false;
      }
      if (
        c.linkage?.supplierEnvironmentMatched !== true ||
        c.linkage?.observedSupplierEnvironment !== criteria.supplierEnvironment
      ) {
        return false;
      }

      // 5. Supplier account expectation: caller must provide supplierAccountId, and candidate must match
      if (!criteria.supplierAccountId || criteria.supplierAccountId.trim().length === 0) {
        return false;
      }
      if (!c.supplierAccountId || c.supplierAccountId !== criteria.supplierAccountId) {
        return false;
      }

      // 6. Itinerary expectation: candidate slices/segments must be complete with airports and departure
      if (
        !c.slices ||
        c.slices.length === 0 ||
        !c.slices.every((s: PersistedOrderSlice): boolean =>
          Boolean(
            s.segments &&
            s.segments.length > 0 &&
            s.segments.every((seg: PersistedOrderSegment): boolean => {
              const origin = seg.origin?.iata_code;
              const dest = seg.destination?.iata_code;
              const dep = seg.departing_at;
              const arr = seg.arriving_at;
              if (!origin || origin.trim().length === 0) return false;
              if (!dest || dest.trim().length === 0) return false;
              if (!dep || !arr) return false;
              const depT = new Date(dep).getTime();
              const arrT = new Date(arr).getTime();
              if (Number.isNaN(depT) || Number.isNaN(arrT)) return false;
              return arrT > depT;
            }),
          ),
        )
      ) {
        return false;
      }

      // Caller must provide expected itinerary (or expected slices) - departureDate alone cannot substitute!
      const hasExpectedItinerary =
        Array.isArray(criteria.expectedItinerary) && criteria.expectedItinerary.length > 0;
      const hasExpectedSlices =
        Array.isArray(criteria.expectedSlices) && criteria.expectedSlices.length > 0;
      if (!hasExpectedItinerary && !hasExpectedSlices) {
        return false;
      }

      if (criteria.expectedDepartureDate) {
        const firstSlice = c.slices[0];
        const firstSegment = firstSlice?.segments?.[0];
        const departingAt = firstSegment?.departing_at;
        if (!departingAt) return false;
        if (criteria.expectedDepartureDate.includes('T')) {
          const expDepT = new Date(criteria.expectedDepartureDate).getTime();
          if (Number.isNaN(expDepT)) return false;
          if (
            new Date(departingAt).toISOString() !==
            new Date(criteria.expectedDepartureDate).toISOString()
          ) {
            return false;
          }
        } else {
          const depDateStr = new Date(departingAt).toISOString().slice(0, 10);
          const expDateStr = criteria.expectedDepartureDate.slice(0, 10);
          if (depDateStr !== expDateStr) return false;
        }
      }

      if (hasExpectedSlices) {
        const expSlices = criteria.expectedSlices!;
        if (c.slices.length !== expSlices.length) return false;
        for (let s = 0; s < expSlices.length; s++) {
          const expSlice = expSlices[s];
          const actSlice = c.slices[s];
          if (!expSlice || !actSlice) return false;
          const expSegments = expSlice.segments ?? [];
          const actSegments = actSlice.segments ?? [];
          if (actSegments.length !== expSegments.length || actSegments.length === 0) return false;
          for (let seg = 0; seg < expSegments.length; seg++) {
            const expSeg = expSegments[seg];
            const actSeg = actSegments[seg];
            if (!expSeg || !actSeg) return false;
            if (!expSeg.originIata || expSeg.originIata.trim().length === 0) return false;
            if (!expSeg.destinationIata || expSeg.destinationIata.trim().length === 0) return false;
            if (!expSeg.departureDate || !expSeg.arrivalDate) return false;

            const expDepT = new Date(expSeg.departureDate).getTime();
            const expArrT = new Date(expSeg.arrivalDate).getTime();
            if (Number.isNaN(expDepT) || Number.isNaN(expArrT) || expArrT <= expDepT) return false;

            if (actSeg.origin?.iata_code !== expSeg.originIata) return false;
            if (actSeg.destination?.iata_code !== expSeg.destinationIata) return false;

            if (!actSeg.departing_at || !actSeg.arriving_at) return false;
            const actDepIso = new Date(actSeg.departing_at).toISOString();
            const actArrIso = new Date(actSeg.arriving_at).toISOString();
            const expDepIso = new Date(expSeg.departureDate).toISOString();
            const expArrIso = new Date(expSeg.arrivalDate).toISOString();
            if (actDepIso !== expDepIso || actArrIso !== expArrIso) return false;
          }
        }
      } else if (hasExpectedItinerary) {
        // If flat expectedItinerary is supplied without expectedSlices:
        // Preserve slice boundaries: flat expectedItinerary cannot prove multi-slice layout
        if (c.slices.length !== 1) return false;
        const allSegments = c.slices[0]?.segments ?? [];
        if (allSegments.length !== criteria.expectedItinerary!.length) return false;
        for (let i = 0; i < criteria.expectedItinerary!.length; i++) {
          const expLeg = criteria.expectedItinerary![i];
          const actSeg = allSegments[i];
          if (!expLeg || !actSeg) return false;
          if (!expLeg.originIata || expLeg.originIata.trim().length === 0) return false;
          if (!expLeg.destinationIata || expLeg.destinationIata.trim().length === 0) return false;
          if (!expLeg.departureDate || !expLeg.arrivalDate) return false;

          const expDepT = new Date(expLeg.departureDate).getTime();
          const expArrT = new Date(expLeg.arrivalDate).getTime();
          if (Number.isNaN(expDepT) || Number.isNaN(expArrT) || expArrT <= expDepT) return false;

          if (actSeg.origin?.iata_code !== expLeg.originIata) return false;
          if (actSeg.destination?.iata_code !== expLeg.destinationIata) return false;

          if (!actSeg.departing_at || !actSeg.arriving_at) return false;
          const actDepIso = new Date(actSeg.departing_at).toISOString();
          const actArrIso = new Date(actSeg.arriving_at).toISOString();
          const expDepIso = new Date(expLeg.departureDate).toISOString();
          const expArrIso = new Date(expLeg.arrivalDate).toISOString();
          if (actDepIso !== expDepIso || actArrIso !== expArrIso) return false;
        }
      }

      // 7. Passenger expectation: candidate passengers must be complete (given_name, family_name, born_on, type, id)
      if (
        !c.passengers ||
        c.passengers.length === 0 ||
        !c.passengers.every((p: PersistedOrderPassenger): boolean =>
          Boolean(p.given_name && p.family_name && p.born_on && p.type && p.id),
        )
      ) {
        return false;
      }

      // Caller must provide expected passengers
      if (!criteria.expectedPassengers || criteria.expectedPassengers.length === 0) {
        return false;
      }
      if (
        criteria.passengerCount !== undefined &&
        c.passengers.length !== criteria.passengerCount
      ) {
        return false;
      }
      if (c.passengers.length !== criteria.expectedPassengers.length) {
        return false;
      }

      // One-to-one passenger matching with index tracking (prevents reusing actual passenger for repeated expected identity)
      const matchedPassengerIndices = new Set<number>();
      for (const ep of criteria.expectedPassengers) {
        if (!ep.givenName || !ep.familyName || !ep.dateOfBirth || !ep.type) {
          return false;
        }
        const epDobStr =
          typeof ep.dateOfBirth === 'string'
            ? ep.dateOfBirth.slice(0, 10)
            : ep.dateOfBirth.toISOString().slice(0, 10);
        let foundIdx = -1;
        for (let pIdx = 0; pIdx < c.passengers.length; pIdx++) {
          if (matchedPassengerIndices.has(pIdx)) continue;
          const cp = c.passengers[pIdx];
          if (!cp) continue;
          if (cp.given_name !== ep.givenName) continue;
          if (cp.family_name !== ep.familyName) continue;
          if (cp.type !== ep.type) continue;
          if (cp.born_on !== epDobStr) continue;
          const expectedPid = ep.passengerId ?? ep.id;
          if (expectedPid && cp.id !== expectedPid) continue;
          foundIdx = pIdx;
          break;
        }
        if (foundIdx === -1) return false;
        matchedPassengerIndices.add(foundIdx);
      }
      if (matchedPassengerIndices.size !== c.passengers.length) return false;

      // 8. Known order IDs filter
      if (criteria.knownOrderIds && criteria.knownOrderIds.length > 0) {
        if (!criteria.knownOrderIds.includes(c.orderId)) return false;
      }

      return true;
    });

    let matchStatus: CandidateMatchStatus = 'NONE';
    if (allDiscovered.length === 0) {
      matchStatus = 'NONE';
    } else if (isTruncated) {
      matchStatus = matchedCandidates.length > 0 ? 'MULTIPLE_AMBIGUOUS' : 'UNLINKED_CANDIDATES';
    } else if (matchedCandidates.length === 1) {
      matchStatus = 'SINGLE_MATCHED';
    } else if (matchedCandidates.length > 1) {
      matchStatus = 'MULTIPLE_AMBIGUOUS';
    } else {
      matchStatus = 'UNLINKED_CANDIDATES';
    }

    // A single match identifies a candidate for retrieval. It cannot confirm an order.
    const outcome: NormalizedProviderOutcome = 'UNRESOLVED';

    return {
      outcome,
      candidates: allDiscovered,
      matchStatus,
      matchedOrderId: matchStatus === 'SINGLE_MATCHED' ? matchedCandidates[0]?.orderId : undefined,
      observedAt: new Date(),
      provenance: buildProvenance('CANDIDATE_DISCOVERY', control),
    };
  } catch (error: unknown) {
    return {
      outcome: 'UNRESOLVED',
      candidates: [],
      matchStatus: 'PROVIDER_UNAVAILABLE',
      observedAt: new Date(),
      provenance: buildProvenance('CANDIDATE_DISCOVERY', control),
      errorMessage: error instanceof Error ? error.message : 'Upstream error',
    };
  } finally {
    release();
  }
}

export function mapOrderToCandidate(
  order: UnknownRecord,
  criteria: SupplierCandidateDiscoveryCriteria,
): SupplierDiscoveredCandidate {
  const metadata = asRecord(order.metadata);
  const bookingIntentId = metadata ? (readString(metadata, 'bookingIntentId') ?? null) : null;
  const paymentId = metadata ? (readString(metadata, 'paymentId') ?? null) : null;
  const bookingIntentMatched = Boolean(
    criteria.bookingIntentId && bookingIntentId === criteria.bookingIntentId,
  );
  const bookingReference = readString(order, 'booking_reference');
  const selectedOffers = Array.isArray(order.selected_offers) ? order.selected_offers : undefined;
  const offerId =
    selectedOffers && typeof selectedOffers[0] === 'string'
      ? selectedOffers[0]
      : readString(order, 'offer_id');
  const createdAtStr = readString(order, 'created_at');
  const createdAt = createdAtStr ? new Date(createdAtStr) : undefined;
  const totalAmountStr = readString(order, 'total_amount');
  const observedTotalAmount =
    totalAmountStr && !isNaN(Number(totalAmountStr)) ? Number(totalAmountStr) : undefined;
  const observedCurrency = readString(order, 'total_currency');
  const paymentStatus = asRecord(order.payment_status);
  const awaitingPayment = paymentStatus ? paymentStatus.awaiting_payment === true : undefined;
  const rawStatus =
    awaitingPayment === true ? 'awaiting_payment' : (readString(order, 'status') ?? null);

  const slices = Array.isArray(order.slices)
    ? order.slices
        .map((s: unknown): PersistedOrderSlice | undefined => toPersistedSlice(s))
        .filter((s: PersistedOrderSlice | undefined): s is PersistedOrderSlice => s !== undefined)
    : undefined;

  const passengers = Array.isArray(order.passengers)
    ? order.passengers
        .map((p: unknown): PersistedOrderPassenger | undefined => toPersistedPassenger(p, true))
        .filter(
          (p: PersistedOrderPassenger | undefined): p is PersistedOrderPassenger => p !== undefined,
        )
    : undefined;

  const linkage: ObservationLinkageFacts = {
    bookingIntentMatched,
    observedOrderId: String(order.id),
    observedBookingReference: bookingReference ?? null,
    observedOfferId: offerId ?? null,
    observedBookingIntentId: bookingIntentId,
    observedPaymentId: paymentId,
  };

  let supplierEnvironment: string | undefined;
  if (typeof order.live_mode === 'boolean') {
    supplierEnvironment = order.live_mode ? 'production' : 'test';
    linkage.observedSupplierEnvironment = supplierEnvironment;
    if (criteria.supplierEnvironment) {
      linkage.supplierEnvironmentMatched = supplierEnvironment === criteria.supplierEnvironment;
    }
  }

  const ownerRec = asRecord(order.owner);
  const supplierAccountId =
    readString(order, 'supplierAccountId') ??
    readString(order, 'supplier_account_id') ??
    readString(order, 'account_id') ??
    readString(order, 'owner_id') ??
    (ownerRec ? readString(ownerRec, 'id') : undefined);
  if (supplierAccountId) {
    linkage.observedSupplierAccount = supplierAccountId;
    if (criteria.supplierAccountId) {
      linkage.supplierAccountMatched = supplierAccountId === criteria.supplierAccountId;
    }
  }

  return {
    orderId: String(order.id),
    bookingReference,
    offerId,
    createdAt,
    slices,
    passengers,
    supplierEnvironment,
    supplierAccountId,
    observedTotalAmount,
    observedCurrency,
    rawStatus,
    linkage,
  };
}
