'use client';

import Script from 'next/script';
import { useEffect, useRef, useState } from 'react';
import {
  confirmPaymentAction,
  createPaymentAction,
  getPaymentStatusAction,
} from '@/app/checkout/[intentId]/payment/actions';
import {
  authorizeCard,
  canResumeCard,
  paymentCommand,
  paymentState,
  readReservation,
  type PaymentState,
  type Reservation,
  type StripeConfirmation,
} from './payment-state';

type Card = { mount(target: string): void; destroy(): void };
type Client = StripeConfirmation & { elements(): { create(type: 'card'): Card } };
type Props = {
  intentId: string;
  selectionId: string | null;
  version: number;
  publishableKey: string;
  canCreate: boolean;
};

export function PaymentFormClient({
  intentId,
  selectionId,
  version,
  publishableKey,
  canCreate,
}: Props) {
  const [phase, setPhase] = useState<
    PaymentState | 'loading' | 'ready' | 'submitting' | 'unavailable'
  >('loading');
  const [sdk, setSdk] = useState(false);
  const [paymentId, setPaymentId] = useState('');
  const [reservation, setReservation] = useState<Reservation | null>(null);
  const active = useRef(false);
  const stripe = useRef<{ client: Client; card: Card } | null>(null);
  const storage = 'checkout-payment:' + intentId;

  useEffect(() => {
    try {
      const existing = sessionStorage.getItem(storage);
      if (existing) {
        const saved = readReservation(existing);
        setReservation(saved);
        setPaymentId(saved?.paymentId ?? existing);
        setPhase('pending');
      } else if (!canCreate) {
        setPhase('unavailable');
      }
    } catch {
      setPhase('unavailable');
    }
  }, [storage, canCreate]);

  useEffect(() => {
    if (!sdk || phase !== 'loading') return;
    const factory = Reflect.get(window, 'Stripe') as ((key: string) => Client) | undefined;
    if (!factory) return setPhase('unavailable');
    try {
      const client = factory(publishableKey);
      const card = client.elements().create('card');
      card.mount('#checkout-card');
      stripe.current = { client, card };
      setPhase('ready');
    } catch {
      setPhase('unavailable');
    }
  }, [phase, sdk, publishableKey]);

  useEffect(
    () => () => {
      stripe.current?.card.destroy();
      stripe.current = null;
    },
    [],
  );

  useEffect(() => {
    if (!paymentId || phase !== 'pending') return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      const result = await getPaymentStatusAction(paymentId).catch(() => null);
      if (stopped) return;
      if (result?.ok && canResumeCard(reservation, result.data)) {
        setPhase(stripe.current ? 'ready' : 'loading');
        return;
      }
      const next = result?.ok
        ? paymentState(result.data.status, result.data.bookingIntentStatus)
        : 'pending';
      if (next === 'pending') timer = setTimeout(refresh, 5000);
      else setPhase(next);
    }
    void refresh();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [phase, paymentId, reservation]);

  async function submit() {
    if ((!canCreate && !reservation) || active.current || phase !== 'ready' || !stripe.current)
      return;
    active.current = true;
    setPhase('submitting');
    let canPoll = Boolean(paymentId);
    try {
      const terms = reservation ?? { selectionId, version };
      const created = await createPaymentAction(
        paymentCommand(intentId, terms.selectionId, terms.version),
      );
      if (!created.ok) return setPhase('unavailable');
      const { paymentId: id } = created.data;
      if (reservation && id !== reservation.paymentId) return setPhase('unavailable');
      setPaymentId(id);
      if (created.data.status !== 'READY') {
        const saved = { paymentId: id, selectionId: terms.selectionId, version: terms.version };
        sessionStorage.setItem(storage, JSON.stringify(saved));
        setReservation(saved);
        return setPhase('pending');
      }
      // Persist poll-only state before contacting Stripe, even on a lost response.
      sessionStorage.setItem(storage, id);
      setReservation(null);
      canPoll = true;
      const { client, card } = stripe.current;
      const hold = await authorizeCard(client, created.data.clientSecret, card);
      if (hold === 'failed') return setPhase('failed');
      if (hold === 'authorized') await confirmPaymentAction({ bookingId: intentId, paymentId: id });
      setPhase('pending');
    } catch {
      // A lost response is not proof that the payment failed.
      setPhase(canPoll ? 'pending' : 'unavailable');
    } finally {
      active.current = false;
    }
  }

  return (
    <section className="card space-y-4" aria-label="Card payment">
      {((canCreate && !paymentId) || (reservation && phase === 'loading')) && (
        <Script
          src="https://js.stripe.com/v3"
          onReady={() => setSdk(true)}
          onError={() => setPhase('unavailable')}
        />
      )}
      <div hidden={phase !== 'loading' && phase !== 'ready'}>
        <h2 className="text-lg font-semibold">Card details</h2>
        <div id="checkout-card" className="my-4 rounded border p-4" />
        <button className="btn-primary" disabled={phase !== 'ready'} onClick={submit}>
          Pay now
        </button>
      </div>
      <p role="status">
        {phase === 'loading' && 'Loading secure card entry…'}
        {(phase === 'pending' || phase === 'submitting') &&
          'Waiting for payment and booking confirmation. Please do not pay again.'}
        {phase === 'confirmed' && 'Booking confirmed. Payment received.'}
        {phase === 'failed' && 'Payment was unsuccessful. Please review your booking.'}
        {phase === 'unavailable' &&
          'Payment is unavailable. Check your booking before trying again.'}
      </p>
    </section>
  );
}
