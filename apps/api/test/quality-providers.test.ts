import assert from 'node:assert/strict';
import test from 'node:test';
import { qualityProviders } from './quality-providers';

test('a changed quote does not rewrite the original price, and expiry refuses lookup', async () => {
  const providers = qualityProviders();
  const {
    offers: [offer],
  } = await providers.search.searchOffers({ departureDate: '2030-01-01' });
  assert.equal(providers.setMode('live'), false);
  assert.equal(providers.setMode('changed'), true);
  assert.equal((await providers.search.getOffer(offer.id)).total_amount, '150.00');
  assert.equal(offer.total_amount, '125.00');
  providers.setMode('expired');
  await assert.rejects(providers.search.getOffer(offer.id), /expired/);
  assert.equal(providers.evidence.lookups, 2);
  assert.equal(providers.evidence.payments, 0);
  assert.equal(providers.evidence.orders, 0);
});

test('count refund attempts independently of successful effects', async () => {
  const { stripe, setMode, evidence } = qualityProviders();
  const refund = () =>
    stripe.createRefund('synthetic', 10000, 'requested_by_customer', 'operation-1');
  setMode('failed');
  await assert.rejects(refund(), /refusal/);
  assert.equal(evidence.refundEffects, 0);
  setMode('normal');
  assert.equal((await refund()).id, (await refund()).id);
  await assert.rejects(stripe.createRefund('synthetic', 1, '', 'operation-1'), /conflict/);
  assert.equal(evidence.refunds, 4);
  assert.equal(evidence.refundEffects, 1);
});
