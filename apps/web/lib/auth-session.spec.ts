import assert from 'node:assert/strict';
import test from 'node:test';
import { apiAuthOptions, authOptions } from './auth.ts';

test('server-rendered sessions keep credentials accessible but out of serialized data', async () => {
  const token = { id: 'traveler-1', accessToken: 'synthetic-session-credential' };
  const input = () => ({
    session: { user: { name: 'Traveler' }, expires: '2030-01-01T00:00:00Z' },
    token,
    user: { id: token.id, email: 'traveler@example.invalid', emailVerified: null },
    trigger: 'update' as const,
    newSession: {},
  });
  const internal = await authOptions.callbacks?.session?.(input());
  assert.ok(internal && 'accessToken' in internal);
  assert.equal(internal.accessToken, token.accessToken);
  assert.deepEqual(internal.user, { name: 'Traveler', id: token.id });
  assert.equal(Object.keys(internal).includes('accessToken'), false);
  assert.equal(JSON.stringify(internal).includes(token.accessToken), false);

  const api = await apiAuthOptions.callbacks?.session?.(input());
  assert.ok(api && 'accessToken' in api);
  assert.equal(api.accessToken, token.accessToken);
  assert.equal(JSON.stringify(api).includes(token.accessToken), true);
  assert.deepEqual(api.user, internal.user);
});
