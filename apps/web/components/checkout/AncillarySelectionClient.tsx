'use client';

import { useMemo, useReducer, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import type {
  AncillaryBaggageService,
  AncillaryRowElement,
  CommitAncillarySelectionResponse,
} from '@shared/types/ancillary.types';
import type { AncillaryCatalogPayload } from '@/lib/checkout';
import {
  ancillarySelectionReducer,
  calculateAncillaryTotals,
  createAncillarySelectionState,
  getBaggageSelections,
  getReconciliationIssues,
  getSeatSelections,
} from '@/lib/ancillary-selection';
import { writeAncillaryRecovery } from '@/lib/ancillary-recovery';
import { money } from './ancillary-pricing';
import { BaggageOptions, baggageServicesConflict } from './BaggageOptions';
import { SeatMap } from './SeatMap';

type ServiceView = 'seats' | 'baggage';

type Props = {
  apiUrl: string;
  data: AncillaryCatalogPayload;
  intentId: string;
  accessToken: string;
};

function makeIdempotencyKey(): string {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `ancillary-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function handleTabKeyDown(event: ReactKeyboardEvent<HTMLButtonElement>): void {
  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
  const tabs = Array.from(
    event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]') ?? [],
  );
  const index = tabs.indexOf(event.currentTarget);
  if (index < 0 || tabs.length === 0) return;
  event.preventDefault();
  const nextIndex =
    event.key === 'Home'
      ? 0
      : event.key === 'End'
        ? tabs.length - 1
        : (index + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
  tabs[nextIndex].focus();
  tabs[nextIndex].click();
}

export function AncillarySelectionClient({
  apiUrl,
  data,
  intentId,
  accessToken,
}: Props): JSX.Element {
  const router = useRouter();
  const searchParams = useSearchParams();
  const service = searchParams.get('service') === 'baggage' ? 'baggage' : 'seats';
  const [catalogData, setCatalogData] = useState(data);
  const seatEligiblePassengers = catalogData.passengers.filter(
    (passenger) => passenger.seatEligible,
  );
  const visiblePassengers = service === 'seats' ? seatEligiblePassengers : catalogData.passengers;
  const [activePassengerId, setActivePassengerId] = useState(
    seatEligiblePassengers[0]?.intentPassengerId ?? data.passengers[0]?.intentPassengerId ?? '',
  );
  const [activeSegmentId, setActiveSegmentId] = useState(data.catalog.segments[0]?.segmentId ?? '');
  const [selectionState, dispatch] = useReducer(
    ancillarySelectionReducer,
    data.selection,
    createAncillarySelectionState,
  );
  const [submitting, setSubmitting] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const commitKeyRef = useRef<string | null>(null);
  const submittingRef = useRef(false);

  const activePassenger =
    visiblePassengers.find((passenger) => passenger.intentPassengerId === activePassengerId) ??
    visiblePassengers[0];
  const activeSegment =
    catalogData.catalog.segments.find((segment) => segment.segmentId === activeSegmentId) ??
    catalogData.catalog.segments[0];
  const allBaggageServices = catalogData.catalog.baggageServices;
  const seats = getSeatSelections(selectionState);
  const baggage = getBaggageSelections(selectionState);
  const reconciliationIssues = getReconciliationIssues(selectionState);
  const currency = catalogData.currency ?? catalogData.selection.totals.currency;
  const selectedSeat = seats.find(
    (seat) => seat.intentPassengerId === activePassengerId && seat.segmentId === activeSegmentId,
  );
  const total = useMemo(
    () => calculateAncillaryTotals(selectionState, catalogData.baseAmount ?? '0.00', currency),
    [catalogData.baseAmount, currency, selectionState],
  );

  const setView = (next: ServiceView): void => {
    if (
      next === 'seats' &&
      !seatEligiblePassengers.some((passenger) => passenger.intentPassengerId === activePassengerId)
    ) {
      setActivePassengerId(seatEligiblePassengers[0]?.intentPassengerId ?? '');
    }
    const query = new URLSearchParams(searchParams.toString());
    query.set('service', next);
    router.replace(`/checkout/${intentId}/ancillaries?${query.toString()}`);
  };

  const resetCommitKey = (): void => {
    commitKeyRef.current = null;
  };

  const selectSeat = (element: AncillaryRowElement): void => {
    if (!activePassenger || !activeSegment || !element.designator || element.restricted) return;
    const serviceForPassenger = element.availableServices?.find(
      (item) => item.passengerId === activePassenger.duffelPassengerId,
    );
    if (!serviceForPassenger) return;
    resetCommitKey();
    setError(null);
    dispatch({
      type: 'toggleSeat',
      seat: {
        intentPassengerId: activePassenger.intentPassengerId,
        segmentId: activeSegment.segmentId,
        serviceId: serviceForPassenger.serviceId,
        seatDesignator: element.designator,
        amount: serviceForPassenger.amount,
        currency: serviceForPassenger.currency,
      },
      relatedServiceIds: element.availableServices?.map((item) => item.serviceId) ?? [],
    });
  };

  const setBaggageQuantity = (item: AncillaryBaggageService, quantity: number): void => {
    if (!activePassenger) return;
    resetCommitKey();
    setError(null);
    dispatch({
      type: 'setBaggageQuantity',
      baggage: {
        intentPassengerId: activePassenger.intentPassengerId,
        serviceId: item.serviceId,
        type: item.type,
        weightValue: item.weightValue,
        weightUnit: item.weightUnit,
        quantity,
        amount: item.amount,
        currency: item.currency,
        segmentIds: item.segmentIds,
      },
      conflictingServiceIds: allBaggageServices
        .filter((candidate) => baggageServicesConflict(item, candidate))
        .map((candidate) => candidate.serviceId),
    });
  };

  const refreshCatalog = async (): Promise<void> => {
    if (refreshing) return;
    setRefreshing(true);
    setError(null);
    try {
      const response = await fetch(
        `${apiUrl}/api/bookings/intent/${intentId}/ancillaries?refresh=true`,
        {
          headers: { Authorization: `Bearer ${accessToken}` },
        },
      );
      if (!response.ok)
        throw new Error('We could not refresh the airline choices. Please try again.');
      const refreshed = (await response.json()) as AncillaryCatalogPayload;
      const refreshedSeatServices = refreshed.catalog.segments.flatMap(
        (segment) =>
          segment.seatMap?.cabins.flatMap((cabin) =>
            cabin.rows.flatMap((row) =>
              row.elements.flatMap((element) => element.availableServices ?? []),
            ),
          ) ?? [],
      );
      setCatalogData(refreshed);
      dispatch({
        type: 'reconcileCatalog',
        services: [...refreshedSeatServices, ...refreshed.catalog.baggageServices],
      });
    } catch (refreshError) {
      setError(
        refreshError instanceof Error
          ? refreshError.message
          : 'We could not refresh the airline choices. Please try again.',
      );
    } finally {
      setRefreshing(false);
    }
  };

  const commit = async (): Promise<void> => {
    if (submittingRef.current) return;
    if (reconciliationIssues.length > 0) {
      setError('Resolve the refreshed seat or baggage changes before continuing.');
      return;
    }
    submittingRef.current = true;
    setSubmitting(true);
    setError(null);
    const idempotencyKey = commitKeyRef.current ?? makeIdempotencyKey();
    commitKeyRef.current = idempotencyKey;
    try {
      const response = await fetch(`${apiUrl}/api/bookings/intent/${intentId}/ancillaries`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${accessToken}`,
          'Idempotency-Key': idempotencyKey,
        },
        body: JSON.stringify({
          expectedVersion: catalogData.selectionVersion,
          catalogFingerprint: catalogData.catalog.fingerprint,
          seats: seats.map(({ intentPassengerId, segmentId, serviceId }) => ({
            intentPassengerId,
            segmentId,
            serviceId,
          })),
          baggage: baggage.map(({ intentPassengerId, serviceId, quantity }) => ({
            intentPassengerId,
            serviceId,
            quantity,
          })),
        }),
      });
      if (!response.ok) {
        const details = (await response.json().catch(() => null)) as {
          code?: string;
          message?: string;
        } | null;
        if (
          response.status === 409 ||
          details?.code === 'ANCILLARY_VERSION_CONFLICT' ||
          details?.code === 'ANCILLARY_SELECTION_STALE'
        ) {
          throw new Error(
            'Your choices were updated in another session or are no longer available. Refresh the choices, then try again.',
          );
        }
        throw new Error(
          details?.message || 'We could not save your ancillary choices. Please try again.',
        );
      }
      const committed = (await response.json()) as CommitAncillarySelectionResponse;
      try {
        writeAncillaryRecovery(window.localStorage, {
          intentId,
          selectionId: committed.selectionId,
          selectionVersion: committed.selectionVersion,
          intentExpiresAt: committed.intentExpiresAt,
          updatedAt: new Date().toISOString(),
          seats: seats.map(({ intentPassengerId, segmentId, serviceId, seatDesignator }) => ({
            intentPassengerId,
            segmentId,
            serviceId,
            seatDesignator,
          })),
          baggage: baggage.map(({ intentPassengerId, serviceId, quantity }) => ({
            intentPassengerId,
            serviceId,
            quantity,
          })),
        });
      } catch {
        /* Recovery storage is best-effort; the server commit already succeeded. */
      }
      router.push(`/checkout/${intentId}/review`);
    } catch (commitError) {
      setError(
        commitError instanceof Error
          ? commitError.message
          : 'We could not save your ancillary choices. Please try again.',
      );
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  const selectableBags = allBaggageServices.filter(
    (item) => item.passengerId === activePassenger?.duffelPassengerId,
  );

  return (
    <div className="space-y-6">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div className="space-y-2">
          <p className="text-xs font-semibold uppercase tracking-wider text-text-muted">
            Step 2 of 4 · Tailor your journey
          </p>
          <h1 className="text-3xl font-bold text-text-primary">Your flight extras</h1>
          <p className="max-w-2xl text-text-secondary">
            Seats and baggage are separate views, so you can decide one thing at a time.
          </p>
        </div>
        <button
          type="button"
          onClick={refreshCatalog}
          disabled={refreshing}
          className="btn-secondary disabled:cursor-not-allowed disabled:opacity-60"
        >
          {refreshing ? 'Refreshing choices…' : 'Refresh airline choices'}
        </button>
      </header>

      {error && (
        <div role="alert" className="card bg-bg-cancelled text-text-cancelled p-4">
          <p className="font-semibold">Your changes were not saved</p>
          <p className="mt-1 text-sm">{error}</p>
          {error.toLowerCase().includes('refresh') && (
            <button type="button" onClick={refreshCatalog} className="btn-secondary mt-3">
              Refresh choices
            </button>
          )}
        </div>
      )}
      {reconciliationIssues.length > 0 && (
        <div role="alert" className="card bg-bg-pending p-4 text-text-pending">
          <p className="font-semibold">Review refreshed choices</p>
          <p className="mt-1 text-sm">
            {reconciliationIssues.length} saved choice{reconciliationIssues.length === 1 ? '' : 's'}{' '}
            changed or disappeared. Nothing was substituted automatically.
          </p>
          <button
            type="button"
            onClick={() => dispatch({ type: 'removeFlaggedSelections' })}
            className="btn-secondary mt-3"
          >
            Remove affected choices
          </button>
        </div>
      )}

      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_19rem]">
        <div className="space-y-6">
          <nav
            className="flex w-full gap-1 rounded-xl border border-card-border bg-card p-1 sm:w-fit"
            aria-label="Ancillary service"
          >
            {(['seats', 'baggage'] as const).map((item) => (
              <button
                key={item}
                type="button"
                onClick={() => setView(item)}
                className={`flex-1 rounded-lg px-5 py-3 text-sm font-semibold transition sm:flex-none ${service === item ? 'bg-primary text-primary-foreground shadow-sm' : 'text-text-secondary hover:bg-background'}`}
                aria-current={service === item ? 'page' : undefined}
              >
                {item === 'seats' ? 'Seats' : 'Baggage'}
              </button>
            ))}
          </nav>

          <section className="card space-y-5" aria-label="Traveller and flight selection">
            <div>
              <h2 className="font-semibold text-text-primary">Choose for a traveller</h2>
              <p className="mt-1 text-sm text-text-secondary">
                Seat availability and baggage options are shown for the selected traveller.
              </p>
            </div>
            {service === 'seats' && (
              <div className="flex flex-wrap gap-2" role="tablist" aria-label="Flight segments">
                {catalogData.catalog.segments.map((segment) => (
                  <button
                    key={segment.segmentId}
                    type="button"
                    role="tab"
                    aria-selected={segment.segmentId === activeSegment?.segmentId}
                    tabIndex={segment.segmentId === activeSegment?.segmentId ? 0 : -1}
                    onKeyDown={handleTabKeyDown}
                    onClick={() => {
                      setActiveSegmentId(segment.segmentId);
                      setError(null);
                    }}
                    className={`rounded-lg border px-4 py-2 text-sm font-semibold ${segment.segmentId === activeSegment?.segmentId ? 'border-primary bg-secondary text-text-primary' : 'border-card-border text-text-secondary hover:border-primary'}`}
                  >
                    {segment.origin} → {segment.destination}
                  </button>
                ))}
              </div>
            )}
            <div className="flex flex-wrap gap-2" role="tablist" aria-label="Travellers">
              {visiblePassengers.map((passenger) => (
                <button
                  key={passenger.intentPassengerId}
                  type="button"
                  role="tab"
                  aria-selected={passenger.intentPassengerId === activePassenger?.intentPassengerId}
                  tabIndex={
                    passenger.intentPassengerId === activePassenger?.intentPassengerId ? 0 : -1
                  }
                  onKeyDown={handleTabKeyDown}
                  onClick={() => {
                    setActivePassengerId(passenger.intentPassengerId);
                    setError(null);
                  }}
                  className={`rounded-lg border px-4 py-2 text-sm font-semibold ${passenger.intentPassengerId === activePassenger?.intentPassengerId ? 'border-primary bg-secondary text-text-primary' : 'border-card-border text-text-secondary hover:border-primary'}`}
                >
                  {passenger.displayName}
                </button>
              ))}
            </div>
            {service === 'seats' &&
              seatEligiblePassengers.length < catalogData.passengers.length && (
                <p className="text-sm text-text-secondary">
                  Lap infants are omitted because they do not have a separate seat entitlement.
                </p>
              )}
          </section>

          {service === 'seats' ? (
            <SeatMap
              segment={activeSegment}
              passenger={activePassenger}
              passengers={catalogData.passengers}
              selections={seats}
              selected={selectedSeat}
              segments={catalogData.catalog.segments}
              onSelect={selectSeat}
              currency={currency}
            />
          ) : (
            <BaggageOptions
              services={selectableBags}
              passengerId={activePassenger?.intentPassengerId ?? ''}
              selected={baggage}
              onQuantityChange={setBaggageQuantity}
            />
          )}
        </div>

        <aside className="card h-fit space-y-4 lg:sticky lg:top-6" aria-label="Estimated total">
          <div aria-live="polite" aria-atomic="true">
            <p className="text-xs font-semibold uppercase tracking-wider text-text-muted">
              Your estimate
            </p>
            <p className="mt-1 text-2xl font-bold text-text-primary">
              {money(total.grand, currency)}
            </p>
            <span className="sr-only">
              Estimated total updated to {money(total.grand, currency)}
            </span>
          </div>
          <dl className="space-y-2 border-t border-card-border pt-4 text-sm text-text-secondary">
            <div className="flex justify-between gap-4">
              <dt>Flight</dt>
              <dd>{money(total.base, currency)}</dd>
            </div>
            <div className="flex justify-between gap-4">
              <dt>Seats</dt>
              <dd>{money(total.seats, currency)}</dd>
            </div>
            <div className="flex justify-between gap-4">
              <dt>Baggage</dt>
              <dd>{money(total.baggage, currency)}</dd>
            </div>
          </dl>
          <button
            type="button"
            onClick={commit}
            disabled={submitting || reconciliationIssues.length > 0}
            className="btn-primary w-full disabled:cursor-not-allowed disabled:opacity-60"
          >
            {submitting ? 'Saving choices…' : 'Continue to review'}
          </button>
          <p className="text-xs text-text-muted">
            Your selection is checked against current airline availability before it is saved.
          </p>
        </aside>
      </div>
    </div>
  );
}
