import 'server-only';

// Next inlines direct NEXT_PUBLIC_* reads at build time. Prefer the request
// server's public settings when a single build runs at different origins.
export function checkoutApiOrigin(): string {
  const runtime = process.env;
  const value =
    runtime.NEXT_PUBLIC_API_URL || process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3001';
  const url = URL.canParse(value) ? new URL(value) : null;
  if (
    !url ||
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  ) {
    throw new Error('NEXT_PUBLIC_API_URL must be an HTTP(S) origin.');
  }
  return url.origin;
}

export function checkoutStripeKey(): string | undefined {
  const runtime = process.env;
  const key =
    runtime.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY || process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY;
  return key?.startsWith('pk_test_') ? key : undefined;
}
