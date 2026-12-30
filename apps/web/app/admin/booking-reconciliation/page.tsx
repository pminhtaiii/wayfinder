import { redirect } from 'next/navigation';
import { BookingReconciliationQueue } from '@/components/admin/BookingReconciliationQueue';
import { listCases, loadCase, reconcile } from './actions';

export const dynamic = 'force-dynamic';

const path = '/admin/booking-reconciliation';
const login = '/login?callbackUrl=' + encodeURIComponent(path);

async function requestCheck(id: string) {
  'use server';
  const result = await reconcile(id);
  if (!result.ok && result.reason === 'unauthenticated') redirect(login);
  redirect(path + '?caseId=' + encodeURIComponent(id) + (result.ok ? '' : '&check=failed'));
}

function unavailable(reason: string) {
  if (reason === 'unauthenticated') redirect(login);
  return (
    <main className="mx-auto max-w-xl p-8">
      <p role="alert">
        {reason === 'forbidden'
          ? 'Administrator access is required.'
          : 'Unable to load the reconciliation queue.'}
      </p>
      <a className="underline" href="/dashboard">
        Back to dashboard
      </a>
    </main>
  );
}

export default async function ReconciliationPage({
  searchParams,
}: {
  searchParams: Promise<{ caseId?: string; check?: string }>;
}) {
  const items = await listCases();
  if (!items.ok) return unavailable(items.reason);
  const { caseId, check } = await searchParams;
  const response = caseId ? await loadCase(caseId) : null;
  if (response && !response.ok && response.reason !== 'unavailable')
    return unavailable(response.reason);
  const detail = response?.ok ? response.data : undefined;

  return (
    <main className="mx-auto max-w-6xl space-y-5 p-6 text-[var(--theme-card-foreground)]">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-3xl font-semibold">Booking reconciliation</h1>
        <a href={path} className="underline">
          Refresh queue
        </a>
      </div>
      <p>Review pending cases, oldest first. A provider check alone does not confirm a booking.</p>
      {check === 'failed' && (
        <p role="alert">The check could not be verified. Refresh the queue before trying again.</p>
      )}
      {caseId && !detail && <p role="alert">Case details are unavailable.</p>}
      <BookingReconciliationQueue
        items={items.data}
        detail={detail}
        now={Date.now()}
        controls={
          detail && (
            <form action={requestCheck.bind(null, detail.id)}>
              <button
                type="submit"
                className="rounded-lg bg-[var(--dashboard-action-primary)] px-5 py-3 font-semibold text-white"
              >
                Reconcile
              </button>
            </form>
          )
        }
      />
    </main>
  );
}
