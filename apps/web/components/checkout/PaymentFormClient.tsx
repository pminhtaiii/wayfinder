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
  paymentState,
  type PaymentState,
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
  const [phase, setPhase] = useState<PaymentState | 'loading' | 'ready' | 'unavailable'>('loading');
  const [sdk, setSdk] = useState(false);
  const [paymentId, setPaymentId] = useState('');
  const active = useRef(false);
  const stripe = useRef<{ client: Client; card: Card } | null>(null);
  const storage = 'checkout-payment:' + intentId;

  useEffect(() => {
    try {
      const existing = sessionStorage.getItem(storage);
      if (existing) {
        setPaymentId(existing);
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
  }, [phase, paymentId]);

  async function submit() {
    if (!canCreate || active.current || phase !== 'ready' || !stripe.current) return;
    active.current = true;
    setPhase('pending');
    try {
      const created = await createPaymentAction({
        bookingIntentId: intentId,
        idempotencyKey: 'create:' + intentId + ':' + version,
        ...(selectionId
          ? { ancillarySelectionId: selectionId, ancillarySelectionVersion: version }
          : {}),
      });
      if (!created.ok) return setPhase('unavailable');
      const { paymentId: id } = created.data;
      sessionStorage.setItem(storage, id);
      setPaymentId(id);
      if (created.data.status !== 'READY') return;
      const { client, card } = stripe.current;
      const hold = await authorizeCard(client, created.data.clientSecret, card);
      if (hold === 'failed') return setPhase('failed');
      if (hold !== 'authorized') return;
      await confirmPaymentAction({ bookingId: intentId, paymentId: id });
    } catch {
      // A lost response is not proof that the payment failed.
      setPhase('pending');
    }
  }

  return (
    <section className="card space-y-4" aria-label="Card payment">
      {canCreate && !paymentId && (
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
        {phase === 'pending' &&
          'Waiting for payment and booking confirmation. Please do not pay again.'}
        {phase === 'confirmed' && 'Booking confirmed. Payment received.'}
        {phase === 'failed' && 'Payment was unsuccessful. Please review your booking.'}
        {phase === 'unavailable' &&
          'Payment is unavailable. Check your booking before trying again.'}
      </p>
    </section>
  );
}
