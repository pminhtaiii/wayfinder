import { startStripeServer } from './stripe-server';

it('counts a rejected duplicate capture independently of successful effects', async () => {
  const runId = 'capture-count';
  const provider = await startStripeServer({ runId });
  try {
    const url = provider.origin + '/v1/payment_intents';
    const headers = { authorization: 'Bearer ' + provider.applicationCredential };
    const create = await fetch(url, {
      method: 'POST',
      headers,
      body: new URLSearchParams({
        currency: 'eur',
        amount: '10000',
        capture_method: 'manual',
        customer: 'cus_fixture',
        'metadata[bookingIntentId]': 'bi_count',
        'metadata[paymentId]': 'payment_count',
      }),
    });
    expect(create.status).toBe(200);
    const { id } = await create.json();
    const action = async (name: string) => {
      const result = await fetch(url + '/' + id + '/' + name, {
        method: 'POST',
        headers,
        body: new URLSearchParams(name === 'confirm' ? { payment_method: 'pm_fixture' } : {}),
      });
      await result.arrayBuffer();
      return result.status;
    };
    expect(await action('confirm')).toBe(200);
    const before = await provider.inspect(runId);
    expect(before.captureRequests).toBe(0);
    expect(await action('capture')).toBe(200);
    expect(await action('capture')).toBe(400);
    const after = await provider.inspect(runId);
    expect(after.captureRequests).toBe(2);
    expect(after.sideEffectCount - before.sideEffectCount).toBe(1);
  } finally {
    await provider.close();
  }
});
