import { startStripeServer } from './stripe-server';

describe('controlled hold and compensation evidence', () => {
  const runId = 'hold-clock';
  const bookingIntentId = 'intent_fixture';
  let simulator: Awaited<ReturnType<typeof startStripeServer>>;
  let url: string;
  let id: string;
  beforeEach(async () => {
    simulator = await startStripeServer({ runId });
    url = simulator.origin + '/v1/payment_intents';
    const create = await post(url, {
      amount: '13250',
      currency: 'usd',
      customer: 'cus_fixture',
      capture_method: 'manual',
      'metadata[bookingIntentId]': bookingIntentId,
      'metadata[paymentId]': 'payment_fixture',
    });
    expect(create.ok).toBe(true);
    id = (await create.json()).id;
  });
  afterEach(async () => {
    await simulator.close();
  });
  function post(target: string, data: Record<string, string> = {}) {
    return fetch(target, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + simulator.applicationCredential },
      body: new URLSearchParams(data),
    });
  }
  async function hold() {
    const response = await post(url + '/' + id + '/confirm', { payment_method: 'pm_fixture' });
    expect(response.status).toBe(200);
    return (
      await (
        await fetch(url + '/' + id + '?expand[]=latest_charge', {
          headers: { authorization: 'Bearer ' + simulator.applicationCredential },
        })
      ).json()
    ).latest_charge.payment_method_details.card.capture_before;
  }
  it.each([
    ['SHORT_HOLD', 60],
    ['EARLY_EXPIRY', 600],
  ] as const)('expires %s exactly once and rejects late capture', async (outcome, seconds) => {
    await simulator.selectFault(runId, {
      bookingIntentId,
      provider: 'STRIPE',
      purpose: 'AUTHORIZATION',
      outcome,
    });
    const begin = Math.floor(Date.now() / 1000);
    const expiry = await hold();
    expect(expiry).toBeGreaterThanOrEqual(begin + seconds);
    expect(expiry).toBeLessThanOrEqual(Math.floor(Date.now() / 1000) + seconds);
    await expect(simulator.advanceClock('wrong-run', seconds * 1000)).rejects.toThrow();
    expect((await simulator.inspect(runId)).paymentIntents[0].status).toBe('requires_capture');
    await simulator.advanceClock(runId, seconds * 1000);
    await simulator.advanceClock(runId, seconds * 1000);
    const ledger = await simulator.inspect(runId);
    expect(ledger.paymentIntents[0].status).toBe('canceled');
    expect(ledger.pendingEventIds).toHaveLength(2);
    expect((await post(url + '/' + id + '/capture')).status).toBe(400);
  });
  it.each(['REFUND', 'AUTHORIZATION_RELEASE'] as const)(
    'retains late %s evidence after disconnect',
    async (purpose) => {
      await hold();
      if (purpose === 'REFUND') expect((await post(url + '/' + id + '/capture')).ok).toBe(true);
      await simulator.selectFault(runId, {
        bookingIntentId,
        provider: 'STRIPE',
        purpose,
        outcome: 'CREATE_COMMITTED_LOST_RESPONSE',
      });
      const response =
        purpose === 'REFUND'
          ? post(simulator.origin + '/v1/refunds', { payment_intent: id })
          : post(url + '/' + id + '/cancel');
      await expect(response).rejects.toThrow();
      const ledger = await simulator.inspect(runId);
      const event = await simulator.releaseEvent(
        runId,
        ledger.pendingEventIds[ledger.pendingEventIds.length - 1],
      );
      expect(JSON.parse(event.body).type).toBe(
        purpose === 'REFUND' ? 'charge.refunded' : 'payment_intent.canceled',
      );
      expect(ledger.refunds).toHaveLength(purpose === 'REFUND' ? 1 : 0);
      expect(ledger.paymentIntents[0].status).toBe(purpose === 'REFUND' ? 'succeeded' : 'canceled');
    },
  );
});
