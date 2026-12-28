import { registerTraveler } from './traveler';
import { qualityOrigin as baseURL } from './web-origin';
import { request } from '@playwright/test';
import { randomUUID } from 'node:crypto';

// Verify the real JSON pipeline before opening a browser for every journey.
// Keep server compilation outside the per-case timing budget on cold dev servers.
export default async function setup() {
  const intake = process.env.QUALITY_LANE === 'intake';
  const api = await request.newContext({ baseURL, timeout: 120000 });
  try {
    if (!(await api.get('/register')).ok()) throw Error('Registration page unavailable');
    await registerTraveler(api);
    const missing = randomUUID();
    const routes = ['/', '/profile', '/api/profile'];
    if (!intake) routes.push('/search', '/bookings/' + missing);
    for (const route of routes) {
      const page = await api.get(route);
      if (!page.ok())
        throw Error('Quality route unavailable: ' + route + ' (' + page.status() + ')');
    }
    if (intake) return;
    // A nonexistent booking must stop before the airline.
    const quote = await api.post(
      '/api/booking-management/bookings/' + missing + '/cancellation/quote',
    );
    if (quote.status() !== 404) throw Error('Expected a missing booking, got ' + quote.status());
    const ledger = await api.get('http://127.0.0.1:3001/test/quality/evidence');
    if ((await ledger.json()).quotes !== 0) throw Error('Missing booking reached the supplier');
  } finally {
    await api.dispose();
  }
}
