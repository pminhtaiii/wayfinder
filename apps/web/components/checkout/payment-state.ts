export type PaymentState = 'pending' | 'confirmed' | 'failed';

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
