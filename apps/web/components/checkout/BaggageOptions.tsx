import type {
  AncillaryBaggageService,
  NormalizedBaggageSelection,
} from '@shared/types/ancillary.types';
import { calculateBaggageSavings } from '@/lib/ancillary-selection';
import { money } from './ancillary-pricing';

export function baggageServicesConflict(
  left: AncillaryBaggageService,
  right: AncillaryBaggageService,
): boolean {
  return (
    left.serviceId !== right.serviceId &&
    left.type.toLowerCase() === right.type.toLowerCase() &&
    left.weightValue === right.weightValue &&
    left.weightUnit?.toLowerCase() === right.weightUnit?.toLowerCase() &&
    left.segmentIds.some((segmentId) => right.segmentIds.includes(segmentId))
  );
}

export function BaggageOptions({
  services,
  passengerId,
  selected,
  onQuantityChange,
}: {
  services: AncillaryBaggageService[];
  passengerId: string;
  selected: NormalizedBaggageSelection[];
  onQuantityChange: (service: AncillaryBaggageService, quantity: number) => void;
}): JSX.Element {
  if (!services.length)
    return (
      <section className="card" role="status">
        <h2 className="text-xl font-bold text-text-primary">No extra baggage is available</h2>
        <p className="mt-2 text-sm text-text-secondary">
          The airline has not offered additional baggage for this traveller.
        </p>
      </section>
    );
  const selectedServices = selected
    .filter((choice) => choice.intentPassengerId === passengerId && choice.quantity > 0)
    .flatMap((choice) => services.filter((item) => item.serviceId === choice.serviceId));
  const groups = [
    { title: 'Full journey', services: services.filter((item) => item.segmentIds.length > 1) },
    {
      title: 'This flight only',
      services: services.filter((item) => item.segmentIds.length === 1),
    },
  ].filter((group) => group.services.length > 0);

  return (
    <section className="space-y-5" aria-labelledby="baggage-title">
      <div>
        <p className="text-xs font-semibold uppercase tracking-wider text-text-muted">
          Your journey
        </p>
        <h2 id="baggage-title" className="mt-1 text-2xl font-bold text-text-primary">
          Extra baggage
        </h2>
        <p className="mt-2 text-sm text-text-secondary">
          Add bags only where the airline offers them. Prices come directly from the current
          catalog.
        </p>
      </div>
      {groups.map((group) => (
        <section
          key={group.title}
          className="space-y-3"
          aria-labelledby={`baggage-${group.title.replaceAll(' ', '-').toLowerCase()}`}
        >
          <h3
            id={`baggage-${group.title.replaceAll(' ', '-').toLowerCase()}`}
            className="text-lg font-bold text-text-primary"
          >
            {group.title}
          </h3>
          {group.services.map((item) => {
            const quantity =
              selected.find(
                (choice) =>
                  choice.intentPassengerId === passengerId && choice.serviceId === item.serviceId,
              )?.quantity ?? 0;
            const conflictingSelection = selectedServices.find((selectedService) =>
              baggageServicesConflict(item, selectedService),
            );
            const blocked = quantity === 0 && Boolean(conflictingSelection);
            const label = `${item.type.replace('_', ' ')}${item.weightValue ? ` · ${item.weightValue} ${item.weightUnit ?? ''}` : ''}`;
            const savings =
              item.segmentIds.length > 1 ? calculateBaggageSavings(item, services) : null;
            return (
              <article
                key={item.serviceId}
                className={`card flex flex-wrap items-center justify-between gap-4 ${quantity ? 'border-primary ring-1 ring-primary' : ''}`}
              >
                <div>
                  <h4 className="font-bold capitalize text-text-primary">{label}</h4>
                  <p className="mt-1 text-sm text-text-secondary">
                    {money(item.amount, item.currency)} each · applies to{' '}
                    {item.segmentIds.length > 1 ? 'the full journey' : 'one flight segment'}
                    {savings ? ` · Save ${money(savings, item.currency)}` : ''}
                  </p>
                  {blocked && (
                    <p className="mt-1 text-sm font-semibold text-text-pending">
                      Remove the overlapping{' '}
                      {conflictingSelection?.segmentIds.length === 1
                        ? 'flight-only'
                        : 'full-journey'}{' '}
                      choice first.
                    </p>
                  )}
                </div>
                <label className="flex items-center gap-2 text-sm font-semibold text-text-primary">
                  Quantity
                  <select
                    aria-label={`${label} quantity`}
                    value={quantity}
                    disabled={blocked}
                    onChange={(event) => onQuantityChange(item, Number(event.target.value))}
                    className="rounded-lg border border-card-border bg-background px-3 py-2 text-text-primary disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    <option value={0}>0</option>
                    {Array.from({ length: item.maxQuantity }, (_, index) => index + 1).map(
                      (value) => (
                        <option key={value} value={value}>
                          {value}
                        </option>
                      ),
                    )}
                  </select>
                </label>
              </article>
            );
          })}
        </section>
      ))}
      <p className="rounded-xl border border-card-border bg-background p-4 text-sm text-text-secondary">
        <span className="font-semibold text-text-primary">
          Baggage availability is supplier-controlled.
        </span>{' '}
        Journey-wide and flight-only choices with overlapping coverage cannot be combined.
      </p>
    </section>
  );
}
