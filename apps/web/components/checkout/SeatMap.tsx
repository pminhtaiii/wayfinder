import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import type {
  AncillaryRowElement,
  AncillarySeatService,
  NormalizedSeatSelection,
} from '@shared/types/ancillary.types';
import type { AncillaryCatalogPayload } from '@/lib/checkout';
import { money, priceKey } from './ancillary-pricing';

type SeatTier =
  | 'standard'
  | 'economy'
  | 'economyPreferred'
  | 'premiumEconomy'
  | 'business'
  | 'first';

const tierClasses: Record<SeatTier, string> = {
  standard: 'border-match-bar-fair bg-match-bar-fair text-primary-foreground',
  economy: 'border-match-bar-fair bg-match-bar-fair text-primary-foreground',
  economyPreferred: 'border-text-match-fair bg-text-match-fair text-primary-foreground',
  premiumEconomy: 'border-match-bar-strong bg-match-bar-strong text-primary-foreground',
  business: 'border-text-confirmed bg-text-confirmed text-primary-foreground',
  first: 'border-match-bar-weak bg-match-bar-weak text-primary-foreground',
};

function seatTier(service: AncillarySeatService, orderedPrices: string[]): SeatTier {
  const index = Math.max(0, orderedPrices.indexOf(priceKey(service)));
  return (['economy', 'economyPreferred', 'premiumEconomy', 'business', 'first'] as SeatTier[])[
    index % 5
  ];
}

function isSeat(element: AncillaryRowElement): boolean {
  return element.type === 'seat' && Boolean(element.designator);
}

export function SeatMap({
  segment,
  passenger,
  passengers,
  selections,
  selected,
  segments,
  onSelect,
  currency,
}: {
  segment: AncillaryCatalogPayload['catalog']['segments'][number] | undefined;
  passenger: AncillaryCatalogPayload['passengers'][number] | undefined;
  passengers: AncillaryCatalogPayload['passengers'];
  selections: NormalizedSeatSelection[];
  selected: NormalizedSeatSelection | undefined;
  segments: AncillaryCatalogPayload['catalog']['segments'];
  onSelect: (element: AncillaryRowElement) => void;
  currency: string;
}): JSX.Element {
  const allSeatServices = useMemo(
    () =>
      segments.flatMap(
        (segment) =>
          segment.seatMap?.cabins.flatMap((cabin) =>
            cabin.rows.flatMap((row) =>
              row.elements.flatMap((element) => element.availableServices ?? []),
            ),
          ) ?? [],
      ),
    [segments],
  );
  const seatPrices = useMemo(
    () =>
      Array.from(new Map(allSeatServices.map((item) => [priceKey(item), item])).values()).sort(
        (a, b) => Number(a.amount) - Number(b.amount),
      ),
    [allSeatServices],
  );
  const gridRef = useRef<HTMLDivElement>(null);
  const scopeKey = `${segment?.segmentId ?? 'none'}:${passenger?.intentPassengerId ?? 'none'}`;
  const previousScopeRef = useRef(scopeKey);
  const [rovingServiceId, setRovingServiceId] = useState<string | null>(
    selected?.serviceId ?? null,
  );

  useEffect(() => {
    if (previousScopeRef.current === scopeKey) return;
    previousScopeRef.current = scopeKey;
    setRovingServiceId(selected?.serviceId ?? null);
    window.requestAnimationFrame(() => {
      const cells = Array.from(
        gridRef.current?.querySelectorAll<HTMLButtonElement>('[role="gridcell"]:not([disabled])') ??
          [],
      );
      const target =
        cells.find((cell) => cell.dataset.seatServiceId === selected?.serviceId) ?? cells[0];
      target?.focus();
    });
  }, [scopeKey, selected?.serviceId]);

  if (!passenger?.seatEligible) {
    return (
      <section className="card" role="status">
        <h2 className="text-xl font-bold text-text-primary">Seat selection is unavailable</h2>
        <p className="mt-2 text-sm text-text-secondary">
          This traveller is not eligible for a seat selection on this journey.
        </p>
      </section>
    );
  }
  if (!segment?.seatMapAvailable || !segment.seatMap) {
    return (
      <section className="card" role="status">
        <h2 className="text-xl font-bold text-text-primary">
          Seats will be assigned by the airline
        </h2>
        <p className="mt-2 text-sm text-text-secondary">
          A seat map is not available for this flight segment.
        </p>
      </section>
    );
  }

  const rows = segment.seatMap.cabins.flatMap((cabin) => cabin.rows);
  const columnElements = rows[0]?.elements ?? [];
  const priceKeys = seatPrices.map(priceKey);
  const activePassengerNumber =
    passengers.findIndex((item) => item.intentPassengerId === passenger.intentPassengerId) + 1;
  const firstAvailableServiceId = rows
    .flatMap((row) => row.elements)
    .flatMap((element) => element.availableServices ?? [])
    .find((item) => item.passengerId === passenger.duffelPassengerId)?.serviceId;
  const activeRovingServiceId = rovingServiceId ?? selected?.serviceId ?? firstAvailableServiceId;

  const handleSeatKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>): void => {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return;
    const cells = Array.from(
      gridRef.current?.querySelectorAll<HTMLButtonElement>('[role="gridcell"]:not([disabled])') ??
        [],
    );
    const row = Number(event.currentTarget.dataset.seatRow);
    const column = Number(event.currentTarget.dataset.seatColumn);
    const candidates = cells.filter((cell) => {
      const candidateRow = Number(cell.dataset.seatRow);
      const candidateColumn = Number(cell.dataset.seatColumn);
      if (event.key === 'ArrowLeft') return candidateRow === row && candidateColumn < column;
      if (event.key === 'ArrowRight') return candidateRow === row && candidateColumn > column;
      if (event.key === 'ArrowUp') return candidateColumn === column && candidateRow < row;
      return candidateColumn === column && candidateRow > row;
    });
    const next = candidates.sort((left, right) => {
      const leftDistance =
        Math.abs(Number(left.dataset.seatRow) - row) +
        Math.abs(Number(left.dataset.seatColumn) - column);
      const rightDistance =
        Math.abs(Number(right.dataset.seatRow) - row) +
        Math.abs(Number(right.dataset.seatColumn) - column);
      return leftDistance - rightDistance;
    })[0];
    if (!next) return;
    event.preventDefault();
    setRovingServiceId(next.dataset.seatServiceId ?? null);
    next.focus();
  };

  return (
    <section className="card space-y-6" aria-labelledby="seat-map-title">
      <div>
        <p className="text-xs font-semibold uppercase tracking-wider text-text-muted">
          {segment.origin} → {segment.destination}
        </p>
        <h2 id="seat-map-title" className="mt-1 text-2xl font-bold text-text-primary">
          Choose a seat for {passenger.displayName}
        </h2>
        <p className="mt-2 text-sm text-text-secondary">
          Seat colours indicate price bands; each price is listed below.
        </p>
      </div>

      <section
        className="rounded-2xl border border-card-border bg-background p-4"
        aria-labelledby="seat-price-guide-title"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 id="seat-price-guide-title" className="font-semibold text-text-primary">
            Seat price guide
          </h3>
          <span className="text-xs text-text-muted">{currency} per traveller</span>
        </div>
        <ul className="mt-4 grid gap-3 sm:grid-cols-2 xl:grid-cols-5">
          {seatPrices.slice(0, 5).map((item, index) => {
            const tier = seatTier(item, priceKeys);
            const labels = ['Economy', 'Economy Preferred', 'Premium Economy', 'Business', 'First'];
            return (
              <li key={priceKey(item)} className="flex items-center gap-3 text-sm">
                <span
                  className={`h-9 w-9 rounded-lg border ${tierClasses[tier]}`}
                  aria-hidden="true"
                />
                <span>
                  <span className="block font-semibold text-text-primary">
                    {labels[index]} · {money(item.amount, item.currency)}
                  </span>
                  <span className="block text-xs text-text-secondary">Supplier fare</span>
                </span>
              </li>
            );
          })}
          <li className="flex items-center gap-3 text-sm">
            <span
              className="flex h-9 w-9 items-center justify-center rounded-lg border border-text-secondary/30 bg-text-secondary/40 text-primary-foreground"
              aria-hidden="true"
            >
              ×
            </span>
            <span>
              <span className="block font-semibold text-text-primary">Unavailable</span>
              <span className="block text-xs text-text-secondary">Not selectable</span>
            </span>
          </li>
        </ul>
      </section>

      <div className="overflow-x-auto rounded-[2rem] border border-card-border bg-background p-5 sm:p-7">
        <div
          ref={gridRef}
          className="mx-auto w-fit min-w-max space-y-3"
          role="grid"
          aria-label={`Seat map from ${segment.origin} to ${segment.destination}`}
        >
          <div className="flex items-center gap-2" role="row" aria-label="Seat columns">
            {columnElements.map((element, index) =>
              isSeat(element) ? (
                <span
                  key={`column-${index}`}
                  className="w-11 text-center text-sm font-bold text-text-primary"
                  role="columnheader"
                >
                  {element.designator?.slice(-1)}
                </span>
              ) : (
                <span
                  key={`column-${index}`}
                  className={element.type === 'aisle' ? 'mx-2 w-20' : 'w-11'}
                  aria-hidden="true"
                />
              ),
            )}
          </div>

          {rows.map((row) => (
            <div key={row.rowNumber} className="flex items-center gap-2" role="row">
              {row.elements.map((element, index) => {
                if (!isSeat(element)) {
                  return (
                    <span
                      key={`${row.rowNumber}-${index}`}
                      className={`flex h-11 items-center justify-center text-sm font-bold text-text-primary ${element.type === 'aisle' ? 'mx-2 w-20' : 'w-11'}`}
                      aria-hidden="true"
                    >
                      {element.type === 'aisle' ? row.rowNumber : ''}
                    </span>
                  );
                }

                const ownService = element.availableServices?.find(
                  (item) => item.passengerId === passenger.duffelPassengerId,
                );
                const relatedServiceIds =
                  element.availableServices?.map((item) => item.serviceId) ?? [];
                const selectedByOther = selections.find(
                  (choice) =>
                    choice.segmentId === segment.segmentId &&
                    choice.intentPassengerId !== passenger.intentPassengerId &&
                    relatedServiceIds.includes(choice.serviceId),
                );
                const selectedByOtherNumber = selectedByOther
                  ? passengers.findIndex(
                      (item) => item.intentPassengerId === selectedByOther.intentPassengerId,
                    ) + 1
                  : null;
                const chosen = selected?.serviceId === ownService?.serviceId;
                const available = !element.restricted && Boolean(ownService) && !selectedByOther;
                const tier = ownService ? seatTier(ownService, priceKeys) : 'standard';
                const state = chosen
                  ? `selected for ${passenger.displayName}`
                  : selectedByOther
                    ? `selected by traveller ${selectedByOtherNumber}`
                    : available
                      ? 'available'
                      : 'unavailable';

                return (
                  <button
                    key={element.designator}
                    type="button"
                    role="gridcell"
                    disabled={!available && !chosen}
                    tabIndex={ownService?.serviceId === activeRovingServiceId ? 0 : -1}
                    data-seat-row={row.rowNumber}
                    data-seat-column={index}
                    data-seat-service-id={ownService?.serviceId}
                    onKeyDown={handleSeatKeyDown}
                    onClick={() => {
                      setRovingServiceId(ownService?.serviceId ?? null);
                      onSelect(element);
                    }}
                    aria-selected={chosen}
                    aria-label={`${element.designator}, ${ownService ? money(ownService.amount, ownService.currency) : 'unavailable'}, ${state}`}
                    className={`relative flex h-11 w-11 items-center justify-center overflow-visible rounded-lg border text-xs font-bold shadow-sm transition motion-reduce:transition-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary ${available || chosen ? tierClasses[tier] : 'cursor-not-allowed border-text-secondary/30 bg-text-secondary/40 text-primary-foreground'}`}
                  >
                    {chosen && ownService ? (
                      <>
                        <span className="pointer-events-none absolute bottom-full left-1/2 z-10 mb-2 -translate-x-1/2 whitespace-nowrap rounded-md border border-card-border bg-card px-2 py-1 text-xs font-semibold text-text-primary shadow-lg">
                          {money(ownService.amount, ownService.currency)}
                        </span>
                        <span
                          className="flex h-7 min-w-7 items-center justify-center rounded-md bg-text-secondary/80 px-2 text-primary-foreground shadow-sm"
                          aria-hidden="true"
                        >
                          {activePassengerNumber}
                        </span>
                      </>
                    ) : selectedByOtherNumber ? (
                      <span
                        className="flex h-7 min-w-7 items-center justify-center rounded-md bg-text-secondary/80 px-2 text-primary-foreground shadow-sm"
                        aria-hidden="true"
                      >
                        {selectedByOtherNumber}
                      </span>
                    ) : available ? null : (
                      '×'
                    )}
                  </button>
                );
              })}
            </div>
          ))}
        </div>
      </div>
      <p className="text-xs text-text-secondary">
        Column letters sit above the seats; row numbers sit in the aisle. Passenger numbers mark
        selected seats and the active selection shows its price · × unavailable.
      </p>
    </section>
  );
}
