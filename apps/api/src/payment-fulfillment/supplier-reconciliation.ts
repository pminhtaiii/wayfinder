import type { Payment } from '@prisma/client';
import { z } from 'zod';
import type { PrismaService } from '@/prisma/prisma.service';
import type {
  FulfillmentGatewayPort,
  PersistedOrderEvidence,
  PortInvocationControl,
  ProviderObservationProvenance,
  SupplierCandidateDiscoveryCriteria,
} from './ports';

const airport = z.object({ iata_code: z.string().regex(/^[A-Z]{3}$/) });
const time = z
  .string()
  .refine((value) => value.includes('T') && Number.isFinite(Date.parse(value)));
const segment = z.object({
  origin: airport,
  destination: airport,
  departing_at: time,
  arriving_at: time,
});
const itinerary = z.array(z.object({ segments: z.array(segment).min(1) })).min(1);
const snapshot = z.object({ id: z.string().min(1), slices: itinerary });

function matchesTrip(actual: unknown, expected: z.infer<typeof itinerary>): boolean {
  const result = itinerary.safeParse(actual);
  if (!result.success || result.data.length !== expected.length) return false;
  return result.data.every((slice, i) => {
    const original = expected[i]?.segments;
    return (
      original?.length === slice.segments.length &&
      slice.segments.every((leg, j) => {
        const source = original[j];
        return (
          source &&
          leg.origin.iata_code === source.origin.iata_code &&
          leg.destination.iata_code === source.destination.iata_code &&
          leg.departing_at === source.departing_at &&
          leg.arriving_at === source.arriving_at
        );
      })
    );
  });
}

function current(
  evidence: ProviderObservationProvenance,
  source: 'CANDIDATE_DISCOVERY' | 'AUTHORITATIVE_READ',
  control: PortInvocationControl,
): boolean {
  return (
    evidence.provider === 'DUFFEL' &&
    evidence.source === source &&
    evidence.operationId === control.operationId &&
    evidence.claimFence === control.claimFence &&
    evidence.attemptId === control.attemptId
  );
}

/** Read-only evidence for the fenced caller. No financial action is authorized here. */
export async function readLinkedOrder(
  gateway: FulfillmentGatewayPort,
  prisma: PrismaService,
  payment: Payment,
  control: PortInvocationControl,
): Promise<PersistedOrderEvidence | null> {
  const supplierEnvironment = process.env.DUFFEL_ENVIRONMENT;
  const supplierAccountId = process.env.DUFFEL_ACCOUNT_ID?.trim();
  if (
    !gateway.discoverCandidates ||
    !gateway.observeOrder ||
    !gateway.observeOrderPayment ||
    !supplierAccountId ||
    (supplierEnvironment !== 'test' && supplierEnvironment !== 'production') ||
    !payment.fulfillmentWorkflowId ||
    !control.operationId ||
    !control.attemptId ||
    control.claimFence === undefined
  )
    return null;

  const operation = await prisma.providerOperation.findFirst({
    where: {
      id: control.operationId,
      provider: 'DUFFEL',
      purpose: 'ORDER_CREATE',
      paymentId: payment.id,
      workflowId: payment.fulfillmentWorkflowId,
      workflow: {
        bookingIntentId: payment.bookingIntentId,
        currentPaymentId: payment.id,
        fence: control.claimFence,
      },
    },
    select: {
      linkedOrderId: true,
      providerObjectId: true,
      workflow: {
        select: {
          bookingIntent: {
            select: {
              supplierOfferId: true,
              rawOfferSnapshot: true,
              passengers: {
                orderBy: { position: 'asc' },
                select: {
                  supplierPassengerId: true,
                  givenName: true,
                  familyName: true,
                  type: true,
                  dateOfBirth: true,
                },
              },
            },
          },
        },
      },
    },
  });
  if (!operation) return null;
  const intent = operation.workflow.bookingIntent;
  const offer = snapshot.safeParse(intent.rawOfferSnapshot);
  if (!offer.success || offer.data.id !== intent.supplierOfferId || !intent.passengers.length)
    return null;

  const knownIds = new Set(
    [operation.linkedOrderId, operation.providerObjectId].filter((id): id is string => id != null),
  );
  if (knownIds.size > 1 || knownIds.has('')) return null;
  const expectedPassengers = intent.passengers.map((p) => ({
    passengerId: p.supplierPassengerId ?? undefined,
    givenName: p.givenName,
    familyName: p.familyName,
    dateOfBirth: p.dateOfBirth.toISOString().slice(0, 10),
    type: p.type === 'INFANT' ? 'infant_without_seat' : p.type.toLowerCase(),
  }));
  const criteria: SupplierCandidateDiscoveryCriteria = {
    bookingIntentId: payment.bookingIntentId,
    paymentId: payment.id,
    supplierAccountId,
    supplierEnvironment,
    offerId: intent.supplierOfferId,
    passengerCount: expectedPassengers.length,
    expectedPassengers,
    knownOrderIds: [...knownIds],
    expectedSlices: offer.data.slices.map((slice) => ({
      segments: slice.segments.map((leg) => ({
        originIata: leg.origin.iata_code,
        destinationIata: leg.destination.iata_code,
        departureDate: leg.departing_at,
        arrivalDate: leg.arriving_at,
      })),
    })),
  };

  const discovery = await gateway.discoverCandidates(criteria, control).catch(() => null);
  const id = discovery?.matchedOrderId;
  if (
    !discovery ||
    discovery.matchStatus !== 'SINGLE_MATCHED' ||
    !id?.trim() ||
    !current(discovery.provenance, 'CANDIDATE_DISCOVERY', control) ||
    (knownIds.size && !knownIds.has(id))
  )
    return null;
  const matches = discovery.candidates.filter((c) => c.orderId === id);
  const candidate = matches[0];
  if (
    matches.length !== 1 ||
    !candidate ||
    !candidate.bookingReference?.trim() ||
    candidate.offerId !== intent.supplierOfferId ||
    candidate.supplierAccountId !== supplierAccountId ||
    candidate.supplierEnvironment !== supplierEnvironment ||
    candidate.linkage?.observedBookingIntentId !== payment.bookingIntentId ||
    candidate.linkage.observedPaymentId !== payment.id ||
    !matchesTrip(candidate.slices, offer.data.slices) ||
    candidate.passengers?.length !== expectedPassengers.length
  )
    return null;

  const passengers = candidate.passengers;
  const matchedIds = new Set<string>();
  for (const traveler of expectedPassengers) {
    const linked = passengers.filter(
      (p) =>
        (!traveler.passengerId || traveler.passengerId === p.id) &&
        traveler.givenName === p.given_name &&
        traveler.familyName === p.family_name &&
        traveler.dateOfBirth === p.born_on &&
        traveler.type === p.type,
    );
    const match = linked[0];
    if (linked.length !== 1 || !match?.id?.trim() || matchedIds.has(match.id)) return null;
    matchedIds.add(match.id);
  }

  const order = await gateway.observeOrder(id, control).catch(() => null);
  if (
    !order ||
    !current(order.provenance, 'AUTHORITATIVE_READ', control) ||
    !order.confirmed ||
    order.outcome !== 'CONFIRMED' ||
    order.orderId !== id ||
    order.bookingReference !== candidate.bookingReference ||
    order.linkage.observedOrderId !== id ||
    order.linkage.knownOrderMatched !== true ||
    order.linkage.observedBookingIntentId !== payment.bookingIntentId ||
    order.linkage.observedPaymentId !== payment.id ||
    !matchesTrip(order.slices, offer.data.slices) ||
    order.passengers?.length !== matchedIds.size ||
    !order.passengers.every(
      (p) => matchedIds.delete(p.id) && passengers.some((q) => q.id === p.id && q.type === p.type),
    )
  )
    return null;

  const balance = await gateway.observeOrderPayment(id, control).catch(() => null);
  if (
    !balance ||
    !current(balance.provenance, 'AUTHORITATIVE_READ', control) ||
    balance.outcome !== 'CONFIRMED' ||
    !balance.paidFromBalance ||
    balance.orderId !== id ||
    !balance.paymentId?.trim() ||
    balance.linkage.observedPaymentId !== balance.paymentId ||
    balance.linkage.observedOrderId !== id ||
    balance.linkage.knownOrderMatched !== true ||
    balance.linkage.observedSupplierEnvironment !== supplierEnvironment ||
    !balance.amount ||
    !Number.isFinite(balance.amount) ||
    balance.amount <= 0 ||
    balance.amount !== candidate.observedTotalAmount ||
    !balance.currency?.match(/^[A-Z]{3}$/) ||
    balance.currency !== candidate.observedCurrency
  )
    return null;

  return {
    id,
    bookingReference: order.bookingReference,
    booking_reference: order.bookingReference,
    slices: order.slices,
    passengers: order.passengers.map(({ id, type }) => ({ id, type })),
  };
}
