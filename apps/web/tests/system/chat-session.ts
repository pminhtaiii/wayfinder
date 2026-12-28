import { expect, type Page, type Response } from '@playwright/test';

// A late dashboard response may arrive after navigation begins. Only the search
// document's own session response can supply the bearer to its chat widget.
export async function openAuthenticatedSearch(
  page: Page,
  origin: string,
  email: string,
  timeout = 30000,
) {
  const search = origin + '/search';
  let current: Response | undefined;
  const observe = (response: Response) => {
    const request = response.request();
    if (
      response.url() === origin + '/api/auth/session' &&
      request.method() === 'GET' &&
      request.headers().referer === search
    )
      current = response;
  };
  page.on('response', observe);
  try {
    await page.goto(search);
    await expect.poll(() => Boolean(current), { timeout }).toBe(true);
    if (!current) throw Error('Search session did not load');
    expect(current.ok()).toBe(true);
    const session = await current.json();
    expect(session.user?.email === email).toBe(true);
    expect(typeof session.accessToken === 'string' && session.accessToken.length > 0).toBe(true);
    await expect(page.getByPlaceholder('Type a message...')).toBeEditable();
  } finally {
    page.off('response', observe);
  }
}
