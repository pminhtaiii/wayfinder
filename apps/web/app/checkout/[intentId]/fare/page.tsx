import Link from 'next/link';
import { notFound } from 'next/navigation';
import { Header } from '@/components/layout/Header';
import { fetchBookingIntent, protectCheckoutRoute } from '@/lib/checkout';
import { AcceptFare } from './AcceptFare';

type Props = { params: Promise<{ intentId: string }> };

export default async function FareReviewPage({ params }: Props) {
  const { accessToken } = await protectCheckoutRoute();
  const { intentId } = await params;
  if (!/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i.test(intentId)) {
    notFound();
  }

  const { intent, errorStatus } = await fetchBookingIntent(intentId, accessToken);
  const available =
    !errorStatus &&
    intent?.intentId === intentId &&
    intent.status === 'PENDING' &&
    Date.parse(intent.intentExpiresAt) > Date.now() &&
    Number.isFinite(intent.confirmedPrice) &&
    /^[A-Z]{3}$/.test(intent.currency);

  return (
    <div className="min-h-screen bg-background">
      <Header />
      <main className="mx-auto w-full max-w-3xl px-4 py-12">
        <section className="card space-y-4">
          {available ? (
            <>
              <h1 className="text-xl font-semibold">Your fare has changed</h1>
              <p>
                The new total is{' '}
                <strong>
                  {intent.confirmedPrice} {intent.currency}
                </strong>
                . Accept this fare to continue or search for another flight.
              </p>
              <AcceptFare intentId={intentId} />
            </>
          ) : (
            <h1 role="alert" className="text-xl font-semibold">
              This fare is unavailable. Please search again.
            </h1>
          )}
          <Link href="/search" className="inline-block text-text-link">
            Search again
          </Link>
        </section>
      </main>
    </div>
  );
}
