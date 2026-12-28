import { qualityDatabase } from './traveler';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { expect, test as base, type Page } from '@playwright/test';
import type { PrismaClient } from '@prisma/client';

const web = 'http://localhost:3000';
const profile = web + '/profile';
const api = web + '/api/profile';

const test = base.extend<{ db: PrismaClient }>({
  db: async ({ baseURL }, provide) => {
    if (baseURL !== web) throw Error('Expected the isolated profile origin');
    const db = qualityDatabase();
    try {
      await provide(db);
    } finally {
      await db.$disconnect();
    }
  },
});

function traveler() {
  return { email: `profile-${randomUUID()}@example.com`, password: `Aa1!${randomUUID()}` };
}

async function authenticate(page: Page, account: ReturnType<typeof traveler>, register = true) {
  await page.goto(web + (register ? '/register' : '/login'));
  await page.getByLabel('Email address', { exact: true }).fill(account.email);
  await page.getByLabel('Password', { exact: true }).fill(account.password);
  await page
    .getByRole('button', { name: register ? 'Create account' : 'Sign in', exact: true })
    .click();
  await expect(page).toHaveURL(web + '/dashboard');
  await page.goto(profile);
  await expect(page.getByLabel('Given name')).toBeVisible();
}

async function save(page: Page, status: number) {
  const response = page.waitForResponse(
    (res) => res.url() === api && res.request().method() === 'PATCH',
  );
  await page.getByRole('button', { name: 'Save profile', exact: true }).click();
  expect((await response).status()).toBe(status);
  if (status === 200) {
    await expect(page.getByText('Your traveler profile is saved securely.')).toBeVisible();
  }
}

async function createProfile(page: Page, db: PrismaClient) {
  const account = traveler();
  await authenticate(page, account);
  await expect(page.getByText('Revision 0', { exact: true })).toBeVisible();
  await page.getByLabel('Title').selectOption('ms');
  await page.getByLabel('Given name').fill('Jane');
  await page.getByLabel('Family name').fill('Tester');
  await page.getByLabel('Date of birth').fill('1995-05-05');
  await page.getByLabel('Gender').selectOption('female');
  await page.getByLabel('Email address').fill(account.email);
  await page.getByLabel('Phone country code').selectOption('+84');
  await page.getByLabel('Phone number', { exact: true }).fill('901234567');
  await save(page, 200);
  const user = await db.user.findUniqueOrThrow({ where: { email: account.email } });
  const row = await db.travelerProfile.findUniqueOrThrow({ where: { userId: user.id } });
  expect(row.revision).toBe(1);
  expect(row.givenName === 'Jane' && row.email === account.email).toBe(true);
  return { account, row };
}

if (process.env.QUALITY_032 === 'true' && process.env.QUALITY_LANE === 'booking') {
  test('saved traveler details survive sign-in but a logged-out session loses access', async ({
    page,
    browser,
    db,
  }) => {
    const { account, row } = await createProfile(page, db);
    // Keep a copy in memory to distinguish token revocation from clearing the browser cookie.
    const previous = await browser.newContext({
      storageState: await page.context().storageState(),
    });
    try {
      expect((await previous.request.get(api)).status()).toBe(200);
      await page.getByRole('button', { name: 'Sign Out' }).click();
      await expect(page).toHaveURL(web + '/login');
      expect((await page.request.get(api)).status()).toBe(401);
      expect((await previous.request.get(api)).status()).toBe(401);
      await page.goto(profile);
      await expect(page).toHaveURL(/^http:\/\/localhost:3000\/login(?:\?|$)/);
    } finally {
      await previous.close();
    }

    await authenticate(page, account, false);
    await page.reload();
    await expect(page.getByText('Revision 1', { exact: true })).toBeVisible();
    await expect(page.getByLabel('Given name')).toHaveValue('Jane');
    expect((await page.getByLabel('Email address').inputValue()) === account.email).toBe(true);
    const current = await db.travelerProfile.findUniqueOrThrow({ where: { userId: row.userId } });
    expect(isDeepStrictEqual(current, row), 'sign-in must keep the original profile').toBe(true);
  });

  test('a stale tab cannot overwrite the latest traveler revision', async ({ page, db }) => {
    const { row } = await createProfile(page, db);
    const stale = await page.context().newPage();
    await stale.goto(profile);
    await expect(stale.getByText('Revision 1', { exact: true })).toBeVisible();
    await stale.getByLabel('Given name').fill('Taylor');

    await page.getByLabel('Given name').fill('Alex');
    await save(page, 200);
    const latest = await db.travelerProfile.findUniqueOrThrow({ where: { id: row.id } });
    expect(latest.revision).toBe(2);
    expect(latest.givenName === 'Alex').toBe(true);

    await save(stale, 409);
    await expect(stale.getByText('Profile revision conflict')).toBeVisible();
    await stale.getByRole('button', { name: 'Refresh and reload latest' }).click();
    await expect(stale.getByText('Revision 2', { exact: true })).toBeVisible();
    await expect(stale.getByLabel('Given name')).toHaveValue('Alex');
    const after = await db.travelerProfile.findUniqueOrThrow({ where: { id: row.id } });
    expect(isDeepStrictEqual(after, latest), 'stale edits must leave the latest row intact').toBe(
      true,
    );
  });

  test('another traveler cannot read or modify a profile by supplying owner identifiers', async ({
    page,
    browser,
    db,
  }) => {
    const { row } = await createProfile(page, db);
    const other = await browser.newContext();
    try {
      const visitor = await other.newPage();
      const account = traveler();
      await authenticate(visitor, account);
      await expect(visitor.getByText('Revision 0', { exact: true })).toBeVisible();
      await expect(visitor.getByLabel('Given name')).toHaveValue('');
      const user = await db.user.findUniqueOrThrow({ where: { email: account.email } });
      expect(user.id !== row.userId).toBe(true);

      // The profile endpoint is session-scoped. A foreign selector must return only
      // the caller's empty profile, including no extra fields from the requested row.
      const selectors = { profileId: row.id, userId: row.userId };
      const read = await visitor.request.get(api, { params: selectors });
      expect(read.status()).toBe(200);
      const empty = {
        profileId: null,
        identity: null,
        contact: null,
        travelDocument: null,
        preferences: null,
        revision: 0,
      };
      expect(isDeepStrictEqual(await read.json(), empty), 'only the caller can be read').toBe(true);
      const write = await visitor.request.patch(api, {
        data: { ...selectors, expectedRevision: row.revision, contact: null },
      });
      expect(write.status()).toBe(400);
      const refusal = await write.text();
      for (const field of [row.id, row.userId, row.email, row.givenName, row.phoneNumber]) {
        expect(field !== null && !refusal.includes(field), 'refusal must omit owner data').toBe(
          true,
        );
      }
      expect(await db.travelerProfile.count({ where: { userId: user.id } })).toBe(0);
      const after = await db.travelerProfile.findUniqueOrThrow({ where: { id: row.id } });
      expect(
        isDeepStrictEqual(after, row),
        'the original traveler still owns the unchanged row',
      ).toBe(true);
      await page.reload();
      await expect(page.getByLabel('Given name')).toHaveValue('Jane');
      await expect(page.getByText('Revision 1', { exact: true })).toBeVisible();
    } finally {
      await other.close();
    }
  });
}
