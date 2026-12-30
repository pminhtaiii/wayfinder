import { expect, test } from '@playwright/test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { require as tsxRequire } from 'tsx/cjs/api';
import type { CaseDetail } from '../app/admin/booking-reconciliation/actions';

test.use({ channel: 'chrome' });

// Playwright transforms JSX into component descriptors. React SSR needs real elements.
const {
  BookingReconciliationQueue,
}: typeof import('../components/admin/BookingReconciliationQueue') = tsxRequire(
  '../components/admin/BookingReconciliationQueue.tsx',
  __filename,
);

const item: CaseDetail = {
  id: '11111111-1111-4111-8111-111111111111',
  state: 'CAPTURE_UNCERTAIN',
  firstUncertainAt: '2026-01-01T01:00:00.000Z',
  escalatedAt: '2026-01-01T01:15:00.000Z',
  lastReconciledAt: null,
  nextReconcileAt: null,
  operations: [{ purpose: 'CAPTURE', status: 'UNRESOLVED', lastObservedAt: null }],
};

function render(detail: CaseDetail) {
  return renderToStaticMarkup(
    React.createElement(BookingReconciliationQueue, {
      items: [item],
      detail,
      now: Date.parse('2026-01-01T01:18:00.000Z'),
      controls: React.createElement('button', {}, 'Reconcile'),
    }),
  );
}

test('an escalated case is keyboard accessible and still pending', async ({ page }) => {
  await page.setContent(render(item));
  const queue = page.getByRole('navigation', { name: 'Active cases' });
  await expect(queue.getByRole('link')).toHaveAttribute('aria-current', 'page');
  await expect(queue).toContainText('18 min');
  await expect(queue).toContainText('Escalated');
  const panel = page.getByRole('region', { name: 'Case details' });
  await expect(panel).toContainText('Unresolved');
  await expect(panel.getByRole('button')).toHaveAccessibleName('Reconcile');
  await queue.getByRole('link').focus();
  await page.keyboard.press('Tab');
  await expect(panel.getByRole('button')).toBeFocused();
});

test('late resolution removes stale queue entries and financial actions', async ({ page }) => {
  for (const state of ['COMPLETED', 'DEFINITIVE_FAILURE'] as const) {
    await page.setContent(render({ ...item, state }));
    await expect(page.getByRole('navigation')).toContainText('No active cases');
    await expect(page.getByRole('button')).toHaveCount(0);
    await expect(page.getByRole('region', { name: 'Case details' })).toContainText(
      'No longer active',
    );
  }
});
