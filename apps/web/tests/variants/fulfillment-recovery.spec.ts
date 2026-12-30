import { expect } from '@playwright/test';
import { financialCase } from './financial-case';
import {
  confirmed,
  noCapture,
  operation,
  pending,
  waitForOperation,
} from './financial-observations';
import './payment-replay';
import './payment-restart';
import './payment-compensation';

financialCase(
  'A02.supplier-rejected',
  'release follows a definitive rejection without an order',
  async (ctx) => {
    await ctx.fault('DUFFEL', 'ORDER_CREATE', 'DEFINITIVE_REJECTION');
    await ctx.pay.click();
    await waitForOperation(ctx, 'ORDER_CREATE', 'DEFINITIVE_FAILURE');
    await waitForOperation(ctx, 'AUTHORIZATION_RELEASE', 'CONFIRMED');
    await expect(ctx.status).toContainText('Payment was unsuccessful', { timeout: 60000 });
    expect((await ctx.supplier()).orders).toHaveLength(0);
    await noCapture(ctx, 'canceled');
  },
);

for (const [variant, created] of [
  ['no-create-lost', false],
  ['created-lost', true],
] as const) {
  financialCase(
    'A03.' + variant,
    'loss of supplier response preserves the first attempt',
    async (ctx) => {
      await ctx.fault(
        'DUFFEL',
        'ORDER_CREATE',
        created ? 'CREATE_COMMITTED_LOST_RESPONSE' : 'NO_CREATE_LOST_RESPONSE',
      );
      await ctx.fault('DUFFEL', 'RECONCILE', 'UNAVAILABLE');
      await ctx.pay.click();
      await waitForOperation(ctx, 'ORDER_CREATE', 'UNRESOLVED');
      await pending(ctx);
      const original = await operation(ctx, 'ORDER_CREATE');
      expect(original.firstUncertainAt).not.toBeNull();
      expect(original.attempts[0]).toMatchObject({
        kind: 'DISPATCH',
        normalizedOutcome: 'UNRESOLVED',
      });
      expect((await ctx.supplier()).orders).toHaveLength(created ? 1 : 0);
      await noCapture(ctx, 'requires_capture');
      await expect
        .poll(
          async () =>
            (await operation(ctx, 'ORDER_CREATE')).attempts.filter(
              (a) => a.kind === 'RECONCILIATION',
            ).length,
          { timeout: 90000 },
        )
        .toBeGreaterThanOrEqual(2);
      if (created) await confirmed(ctx);
      else {
        await pending(ctx);
        await noCapture(ctx, 'requires_capture');
        expect((await ctx.supplier()).orders).toHaveLength(0);
      }
      const after = await operation(ctx, 'ORDER_CREATE');
      expect(after.id).toBe(original.id);
      expect(after.attempts.filter((a) => a.kind === 'DISPATCH')).toEqual([original.attempts[0]]);
    },
  );
}

for (const [variant, observation] of [
  ['zero', 'ZERO_CANDIDATES'],
  ['unlinked', 'UNLINKED_CANDIDATE'],
  ['multiple', 'MULTIPLE_CANDIDATES'],
  ['linked', null],
] as const) {
  financialCase('A04.' + variant, 'only one verified linked order permits capture', async (ctx) => {
    await ctx.fault('DUFFEL', 'ORDER_CREATE', 'CREATE_COMMITTED_LOST_RESPONSE');
    if (observation) {
      // Repeated list reads must not accidentally replace this observation with a unique match.
      for (let index = 0; index < 4; index++) await ctx.fault('DUFFEL', 'RECONCILE', observation);
    }
    await ctx.pay.click();
    await expect
      .poll(
        async () =>
          (await ctx.journal()).some(
            (op) =>
              op.purpose === 'ORDER_CREATE' &&
              op.attempts.some((a) => a.kind === 'RECONCILIATION' && a.completedAt),
          ),
        { timeout: 90000 },
      )
      .toBe(true);
    if (!observation) await confirmed(ctx);
    else {
      await pending(ctx);
      await noCapture(ctx, 'requires_capture');
      expect((await operation(ctx, 'ORDER_CREATE')).status).toBe('UNRESOLVED');
    }
    expect((await ctx.supplier()).orders).toMatchObject([{ status: 'ACTIVE' }]);
    expect(
      (await operation(ctx, 'ORDER_CREATE')).attempts.filter((a) => a.kind === 'DISPATCH'),
    ).toHaveLength(1);
  });
}

for (const [variant, fault] of [
  ['confirmed', 'CONFIRMED'],
  ['failed', 'DEFINITIVE_REJECTION'],
  ['committed-lost', 'CREATE_COMMITTED_LOST_RESPONSE'],
  ['uncommitted-lost', 'UNCOMMITTED_LOST_RESPONSE'],
  ['processing', 'PROCESSING'],
] as const) {
  financialCase(
    'A05.' + variant,
    'capture outcome controls compensation and confirmation',
    async (ctx) => {
      await ctx.fault('STRIPE', 'CAPTURE', fault);
      await ctx.pay.click();
      if (variant === 'failed') {
        await waitForOperation(ctx, 'CAPTURE', 'DEFINITIVE_FAILURE');
        await waitForOperation(ctx, 'ORDER_CANCEL', 'CONFIRMED');
        await waitForOperation(ctx, 'AUTHORIZATION_RELEASE', 'CONFIRMED');
        expect((await ctx.supplier()).orders).toMatchObject([{ status: 'CANCELLED' }]);
        expect((await ctx.stripe()).paymentIntents).toMatchObject([{ status: 'canceled' }]);
        return;
      }
      if (variant === 'confirmed' || variant === 'committed-lost') await confirmed(ctx);
      else {
        await waitForOperation(ctx, 'CAPTURE', 'UNRESOLVED');
        await pending(ctx);
        expect((await ctx.stripe()).paymentIntents).toMatchObject([
          { status: variant === 'processing' ? 'processing' : 'requires_capture' },
        ]);
      }
      if (variant !== 'confirmed') {
        await expect
          .poll(
            async () =>
              (await operation(ctx, 'CAPTURE')).attempts.some(
                (a) => a.kind === 'RECONCILIATION' && a.completedAt,
              ),
            { timeout: 90000 },
          )
          .toBe(true);
      }
      expect((await ctx.supplier()).orders).toMatchObject([{ status: 'ACTIVE' }]);
      expect(
        (await ctx.journal()).some((op) =>
          ['ORDER_CANCEL', 'AUTHORIZATION_RELEASE'].includes(op.purpose),
        ),
      ).toBe(false);
      expect(
        (await operation(ctx, 'CAPTURE')).attempts.filter((a) => a.kind === 'DISPATCH'),
      ).toHaveLength(1);
    },
  );
}

for (const [variant, cancellation, outcome, status] of [
  ['cancelled', 'CONFIRMED', 'CONFIRMED', 'CANCELLED'],
  ['unknown', 'PROCESSING', 'UNRESOLVED', 'CANCELLATION_PENDING'],
  ['rejected', 'DEFINITIVE_REJECTION', 'DEFINITIVE_FAILURE', 'ACTIVE'],
] as const) {
  financialCase(
    'A06.' + variant,
    'cancellation evidence determines whether the hold may be released',
    async (ctx) => {
      await ctx.fault('STRIPE', 'CAPTURE', 'DEFINITIVE_REJECTION');
      await ctx.fault('DUFFEL', 'ORDER_CANCEL', cancellation);
      await ctx.pay.click();
      await waitForOperation(ctx, 'ORDER_CANCEL', outcome);
      expect((await ctx.supplier()).orders).toMatchObject([{ status }]);
      if (variant === 'cancelled') {
        await waitForOperation(ctx, 'AUTHORIZATION_RELEASE', 'CONFIRMED');
        const cancelled = await operation(ctx, 'ORDER_CANCEL');
        const release = await operation(ctx, 'AUTHORIZATION_RELEASE');
        expect(cancelled.lastObservedAt).not.toBeNull();
        expect(release.attempts[0].startedAt.getTime()).toBeGreaterThanOrEqual(
          cancelled.lastObservedAt!.getTime(),
        );
        expect((await ctx.stripe()).paymentIntents).toMatchObject([{ status: 'canceled' }]);
      } else {
        await pending(ctx);
        expect((await ctx.journal()).some((op) => op.purpose === 'AUTHORIZATION_RELEASE')).toBe(
          false,
        );
        expect((await ctx.stripe()).paymentIntents).toMatchObject([{ status: 'requires_capture' }]);
      }
      expect((await ctx.stripe()).refunds).toHaveLength(0);
    },
  );
}
