import Stripe from 'stripe';
import { PortInvocationControl } from '@/payment-fulfillment/ports';

export function buildMockCharge(overrides: {
  id?: string;
  amount?: number;
  amount_refunded?: number;
  currency?: string;
  refunded?: boolean;
  created?: number;
  refunds?: Stripe.ApiList<Stripe.Refund> | null;
}): Stripe.Charge {
  return {
    id: overrides.id ?? 'ch_default',
    object: 'charge',
    amount: overrides.amount ?? 1000,
    amount_captured: 1000,
    amount_refunded: overrides.amount_refunded ?? 0,
    application: null,
    application_fee: null,
    application_fee_amount: null,
    balance_transaction: null,
    billing_details: {
      address: null,
      email: null,
      name: null,
      phone: null,
    },
    calculated_statement_descriptor: null,
    captured: true,
    created: overrides.created ?? 1700000000,
    currency: overrides.currency ?? 'usd',
    customer: null,
    description: null,
    disputed: false,
    failure_balance_transaction: null,
    failure_code: null,
    failure_message: null,
    fraud_details: null,
    invoice: null,
    livemode: false,
    metadata: {},
    on_behalf_of: null,
    outcome: null,
    paid: true,
    payment_intent: null,
    payment_method: null,
    payment_method_details: null,
    receipt_email: null,
    receipt_number: null,
    receipt_url: null,
    refunded: overrides.refunded ?? false,
    refunds: overrides.refunds ?? null,
    review: null,
    shipping: null,
    source: null,
    source_transfer: null,
    statement_descriptor: null,
    statement_descriptor_suffix: null,
    status: 'succeeded',
    transfer_data: null,
    transfer_group: null,
  };
}

export function buildMockRefund(overrides: {
  id?: string;
  amount?: number;
  currency?: string;
  status?: string;
  payment_intent?: string | Stripe.PaymentIntent | null;
  charge?: string | Stripe.Charge | null;
  created?: number;
}): Stripe.Refund {
  return {
    id: overrides.id ?? 're_mock_123',
    object: 'refund',
    amount: overrides.amount ?? 5000,
    balance_transaction: null,
    charge: overrides.charge ?? 'ch_mock_123',
    created: overrides.created ?? 1700000000,
    currency: overrides.currency ?? 'usd',
    metadata: {},
    payment_intent: overrides.payment_intent ?? 'pi_mock_123',
    reason: null,
    receipt_number: null,
    source_transfer_reversal: null,
    status: overrides.status ?? 'succeeded',
    transfer_reversal: null,
  };
}

export function buildMockPaymentIntent(overrides: {
  id?: string;
  status?: Stripe.PaymentIntent.Status;
  amount?: number;
  amount_capturable?: number;
  amount_received?: number;
  currency?: string;
  client_secret?: string | null;
  customer?: string | Stripe.Customer | Stripe.DeletedCustomer | null;
  metadata?: Stripe.Metadata;
  latest_charge?: string | Stripe.Charge | null;
  created?: number;
  canceled_at?: number | null;
}): Stripe.PaymentIntent {
  return {
    id: overrides.id ?? 'pi_default',
    object: 'payment_intent',
    amount: overrides.amount ?? 1000,
    amount_capturable: overrides.amount_capturable ?? 0,
    amount_received: overrides.amount_received ?? 0,
    application: null,
    application_fee_amount: null,
    automatic_payment_methods: null,
    canceled_at: overrides.canceled_at ?? null,
    cancellation_reason: null,
    capture_method: 'manual',
    client_secret: overrides.client_secret ?? 'pi_default_secret',
    confirmation_method: 'automatic',
    created: overrides.created ?? 1700000000,
    currency: overrides.currency ?? 'usd',
    customer: overrides.customer ?? null,
    description: null,
    invoice: null,
    last_payment_error: null,
    latest_charge: overrides.latest_charge ?? null,
    livemode: false,
    metadata: overrides.metadata ?? {},
    next_action: null,
    on_behalf_of: null,
    payment_method: null,
    payment_method_configuration_details: null,
    payment_method_options: null,
    payment_method_types: ['card'],
    processing: null,
    receipt_email: null,
    review: null,
    setup_future_usage: null,
    shipping: null,
    source: null,
    statement_descriptor: null,
    statement_descriptor_suffix: null,
    status: overrides.status ?? 'requires_capture',
    transfer_data: null,
    transfer_group: null,
  };
}

export const createAuthoritativeControl = (
  beforeInvokeImpl?: () => Promise<void>,
  options?: {
    attemptId?: string;
    operationId?: string;
    claimFence?: bigint;
  },
): PortInvocationControl => ({
  beforeInvoke: beforeInvokeImpl
    ? jest.fn().mockImplementation(beforeInvokeImpl)
    : jest.fn().mockResolvedValue(undefined),
  attemptId: options?.attemptId ?? 'att_test_1',
  operationId: options?.operationId ?? 'op_test_1',
  claimFence: options?.claimFence ?? BigInt(1),
});
