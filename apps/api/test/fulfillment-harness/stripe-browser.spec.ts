import { startStripeServer } from './stripe-server';

test('only matching browser credentials authorize a manual hold, never a capture', async () => {
  const runId = 'browser-contract';
  const provider = await startStripeServer({ runId });
  try {
    const url = provider.origin + '/v1/payment_intents';
    const headers = { authorization: 'Bearer ' + provider.applicationCredential };
    const create = await fetch(url, {
      method: 'POST',
      headers,
      body: new URLSearchParams({
        currency: 'usd',
        amount: '13250',
        capture_method: 'manual',
        customer: 'cus_fixture',
        'metadata[bookingIntentId]': 'bi_fixture',
        'metadata[paymentId]': 'payment_fixture',
      }),
    });
    expect(create.status).toBe(200);
    const intent = await create.json();
    const browser = {
      authorization: 'Bearer ' + provider.publishableKey,
      'x-stripe-client-secret': intent.client_secret,
      'content-type': 'application/json',
      origin: 'http://127.0.0.1:3000',
    };
    const body = JSON.stringify({ payment_method: 'tok_fixture_1' });
    const confirm = (override: Record<string, string> = {}) =>
      fetch(url + '/confirm', { method: 'POST', headers: { ...browser, ...override }, body });
    const preflight = await fetch(url + '/confirm', {
      method: 'OPTIONS',
      headers: { origin: browser.origin },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-origin')).toBe(browser.origin);
    const invalidHeaders: Record<string, string>[] = [
      { authorization: 'Bearer pk_test_other' },
      { 'x-stripe-client-secret': intent.id + '_secret_simulated' },
      { origin: 'https://external.invalid' },
    ];
    for (const invalid of invalidHeaders) expect((await confirm(invalid)).ok).toBe(false);
    expect((await provider.inspect(runId)).sideEffectCount).toBe(1);
    const hold = await confirm();
    expect(hold.status).toBe(200);
    const result = await hold.json();
    expect(result).toMatchObject({
      id: intent.id,
      status: 'requires_capture',
      amount_capturable: 13250,
      amount_received: 0,
    });
    expect(result).not.toHaveProperty('client_secret');
    expect(result).not.toHaveProperty('metadata');
    const retrieve = (id: string) =>
      fetch(url + '/retrieve', {
        method: 'POST',
        headers: browser,
        body: JSON.stringify({ payment_intent_id: id }),
      });
    expect((await retrieve('pi_unrelated')).ok).toBe(false);
    expect(await (await retrieve(intent.id)).json()).toEqual(result);
    const read = async () =>
      (await fetch(url + '/' + intent.id + '?expand[]=latest_charge', { headers })).json();
    const observed = await read();
    expect(observed.customer).toBe('cus_fixture');
    const expiry = observed.latest_charge.payment_method_details.card.capture_before;
    expect(expiry).toBeGreaterThan(Date.now() / 1000);
    expect((await read()).latest_charge.payment_method_details.card.capture_before).toBe(expiry);
    for (const path of [
      '/' + intent.id + '/capture',
      '/' + intent.id + '/cancel',
      '',
      '/' + intent.id + '/confirm',
    ]) {
      expect((await fetch(url + path, { method: 'POST', headers: browser, body })).ok).toBe(false);
    }
    expect((await provider.inspect(runId)).sideEffectCount).toBe(2);
    const capture = await fetch(url + '/' + intent.id + '/capture', { method: 'POST', headers });
    expect(capture.ok).toBe(true);
    expect(await read()).toMatchObject({
      amount_capturable: 0,
      amount_received: 13250,
      status: 'succeeded',
      latest_charge: { captured: true, amount_captured: 13250 },
    });
    expect(JSON.stringify(await provider.inspect(runId)).includes(intent.client_secret)).toBe(
      false,
    );
  } finally {
    await provider.close();
  }
});

test('customer creation is server-only, idempotent and redacted', async () => {
  const provider = await startStripeServer({ runId: 'customer' });
  try {
    const create = (key: string, email: string, credential = provider.applicationCredential) =>
      fetch(provider.origin + '/v1/customers', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + credential, 'idempotency-key': key },
        body: new URLSearchParams({ email }),
      });
    const email = 'synthetic@example.invalid';
    expect((await create('key', email, provider.publishableKey)).status).toBe(401);
    const first = await create('key', email);
    expect(first.status).toBe(200);
    const customer = await first.json();
    expect(customer.id).toMatch(/^cus_/);
    expect(JSON.stringify(customer).includes(email)).toBe(false);
    expect(await (await create('key', email)).json()).toEqual(customer);
    expect((await create('key', 'different@example.invalid')).status).toBe(400);
    expect((await (await create('other', email)).json()).id).not.toBe(customer.id);
    const ledger = await provider.inspect('customer');
    expect(ledger.sideEffectCount).toBe(2);
    expect(JSON.stringify(ledger).includes(email)).toBe(false);
  } finally {
    await provider.close();
  }
});
