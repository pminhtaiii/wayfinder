import { randomUUID } from 'node:crypto';
import { qualityOrigin as web } from './web-origin';
import { PrismaClient } from '@prisma/client';
import type { APIRequestContext } from '@playwright/test';

export function qualityDatabase() {
  const url = process.env.DATABASE_URL;
  if (
    process.env.T093_REAL_FLOW !== 'true' ||
    !url ||
    !/^postgresql:\/\/postgres:[a-f0-9]{48}@127\.0\.0\.1:\d+\/quality032$/.test(url)
  ) {
    throw Error('Use the disposable quality stack');
  }
  return new PrismaClient({ datasources: { db: { url } } });
}

// BrowserContext.request shares cookies with its pages. Authenticate through both real
// services and fail before exercising the journey if the session belongs to anyone else.
export async function registerTraveler(request: APIRequestContext) {
  const email = 'quality-' + randomUUID() + '@example.com';
  const password = 'Aa1!' + randomUUID();
  const response = await request.post('http://127.0.0.1:3001/api/auth/register', {
    data: { email, password },
  });
  if (response.status() !== 201) throw Error('Registration failed: ' + response.status());
  const { csrfToken } = await (await request.get(web + '/api/auth/csrf')).json();
  const callback = await request.post(web + '/api/auth/callback/credentials', {
    form: { email, password, csrfToken, json: 'true', callbackUrl: web + '/' },
  });
  if (!callback.ok()) throw Error('Credentials callback failed: ' + callback.status());
  const session = await (await request.get(web + '/api/auth/session')).json();
  if (session.user?.email !== email) throw Error('NextAuth session owner mismatch');
  return email;
}
