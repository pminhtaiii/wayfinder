import React, { type ReactNode } from 'react';
import type { CaseDetail, QueueItem } from '@/app/admin/booking-reconciliation/actions';

function label(key: string) {
  return key.charAt(0) + key.slice(1).toLowerCase().replace(/_/g, ' ');
}

function timestamp(value: string | null) {
  return value ? <time dateTime={value}>{new Date(value).toUTCString()}</time> : 'None recorded';
}

type Props = {
  items: QueueItem[];
  detail?: CaseDetail;
  now: number;
  controls: ReactNode;
};

export function BookingReconciliationQueue({ items, detail, now, controls }: Props) {
  const resolved = detail?.state === 'COMPLETED' || detail?.state === 'DEFINITIVE_FAILURE';
  const active = items.filter((item) => !(resolved && detail?.id === item.id));
  return (
    <div className="grid gap-6 md:grid-cols-[minmax(16rem,2fr)_3fr]">
      <nav
        aria-label="Active cases"
        className="rounded-xl border border-[var(--theme-card-border)] bg-[var(--theme-card)] p-5"
      >
        <h2 className="mb-3 text-xl font-semibold">Active cases ({active.length})</h2>
        {active.length === 0 && <p role="status">No active cases.</p>}
        <ul className="divide-y divide-[var(--theme-card-border)]">
          {active.map((item) => {
            const age = Math.max(0, Math.floor((now - Date.parse(item.firstUncertainAt)) / 60000));
            return (
              <li key={item.id}>
                <a
                  className="block rounded-lg p-3 hover:underline aria-[current=page]:bg-[var(--dashboard-action-primary-bg)]"
                  href={'/admin/booking-reconciliation?caseId=' + item.id}
                  aria-current={detail?.id === item.id ? 'page' : undefined}
                >
                  <strong>{label(item.state)}</strong>
                  <span className="mt-1 block text-sm">
                    {age} min pending{item.escalatedAt && ' · Escalated'}
                  </span>
                  <span className="break-all font-mono text-xs">{item.id}</span>
                  {item.authorizationExpiresAt && (
                    <span className="block text-sm">
                      Hold expires {timestamp(item.authorizationExpiresAt)}
                    </span>
                  )}
                </a>
              </li>
            );
          })}
        </ul>
      </nav>
      <section
        aria-labelledby="case-heading"
        className="rounded-xl border border-[var(--theme-card-border)] bg-[var(--theme-card)] p-5"
      >
        <h2 id="case-heading" className="mb-3 text-xl font-semibold">
          Case details
        </h2>
        {!detail ? (
          <p>Select a case to review its history.</p>
        ) : (
          <>
            <p className="break-all font-mono text-sm">{detail.id}</p>
            <p role="status" className="my-3 font-semibold">
              {resolved ? 'No longer active' : 'Pending'} · {label(detail.state)}
            </p>
            <dl className="grid gap-2 text-sm lg:grid-cols-[auto_1fr]">
              <dt>First uncertain</dt>
              <dd>{timestamp(detail.firstUncertainAt)}</dd>
              <dt>Authorization expires</dt>
              <dd>{timestamp(detail.authorizationExpiresAt ?? null)}</dd>
              <dt>Recovery margin</dt>
              <dd>
                {detail.recoveryMarginMs
                  ? `${detail.recoveryMarginMs / 1000} seconds`
                  : 'Not configured'}
              </dd>
              <dt>Escalated</dt>
              <dd>{timestamp(detail.escalatedAt)}</dd>
              <dt>Last check</dt>
              <dd>{timestamp(detail.lastReconciledAt)}</dd>
              {!resolved && (
                <>
                  <dt>Next check</dt>
                  <dd>{timestamp(detail.nextReconcileAt)}</dd>
                </>
              )}
            </dl>
            <h3 className="mt-6 font-semibold">Provider observations</h3>
            {!detail.operations.length && <p>No observations recorded.</p>}
            <ul className="mb-5 divide-y divide-[var(--theme-card-border)]">
              {detail.operations.map((operation, index) => (
                <li className="py-2" key={index}>
                  {label(operation.purpose)} · {label(operation.status)}
                  <span className="block text-sm">{timestamp(operation.lastObservedAt)}</span>
                </li>
              ))}
            </ul>
            {!resolved && active.some((item) => item.id === detail.id) && controls}
          </>
        )}
      </section>
    </div>
  );
}
