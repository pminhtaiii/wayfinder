export type PaymentState = 'pending' | 'confirmed' | 'failed';

export type Reservation = { paymentId: string; selectionId: string | null; version: number };

// Plain payment IDs are poll-only, including older sessions and ambiguous card
// confirmations. Only a create response without a secret can reopen card entry.
export function readReservation(value: string): Reservation | null {
  if (!value.startsWith('{')) return null;
  const { paymentId, selectionId, version } = JSON.parse(value);
  if (
    typeof paymentId !== 'string' ||
    !paymentId ||
    !(selectionId === null || typeof selectionId === 'string') ||
    !Number.isSafeInteger(version) ||
    version < 0
  )
    throw Error('Invalid reservation');
  return { paymentId, selectionId, version };
}

export function paymentCommand(intentId: string, selectionId: string | null, version: number) {
  return {
    bookingIntentId: intentId,
    idempotencyKey: 'create:' + intentId + ':' + version,
    ...(selectionId
      ? { ancillarySelectionId: selectionId, ancillarySelectionVersion: version }
      : {}),
  };
}

export function canResumeCard(
  reservation: Reservation | null,
  payment: { paymentId: string; status: string; bookingIntentStatus?: string },
) {
  return Boolean(
    reservation &&
    payment.paymentId === reservation.paymentId &&
    payment.status === 'CREATED' &&
    payment.bookingIntentStatus !== 'CONFIRMED',
  );
}

export function paymentState(payment: string, booking?: string): PaymentState {
  if (payment === 'SUCCEEDED' && booking === 'CONFIRMED') return 'confirmed';
  if (['FAILED', 'EXPIRED', 'CANCELLED'].includes(payment) && booking !== 'CONFIRMED') {
    return 'failed';
  }
  return 'pending';
}

export interface StripeConfirmation {
  confirmCardPayment(
    secret: string,
    options: { payment_method: { card: object } },
  ): Promise<{ paymentIntent?: { status: string }; error?: { type?: string } }>;
}

export async function authorizeCard(client: StripeConfirmation, secret: string, card: object) {
  try {
    const result = await client.confirmCardPayment(secret, { payment_method: { card } });
    if (result.error) return result.error.type === 'card_error' ? 'failed' : 'pending';
    switch (result.paymentIntent?.status) {
      case 'requires_capture':
        return 'authorized';
      case 'requires_payment_method':
      case 'canceled':
        return 'failed';
      default:
        return 'pending';
    }
  } catch {
    return 'pending';
  }
}
