import { expect, type Page } from '@playwright/test';

export async function sendChatTurn(page: Page, message: string) {
  const input = page.getByPlaceholder('Type a message...');
  await expect(input).toBeEditable();
  await input.fill(message);
  const [stream] = await Promise.all([
    page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        response.url() === 'http://127.0.0.1:3002/chat/stream' &&
        response.request().postDataJSON().message === message,
    ),
    input.press('Enter'),
  ]);
  expect(stream.status()).toBe(200);
  expect(await stream.finished()).toBeNull();
  // Transport completion alone can precede the reader's last event and React commit.
  await expect(input).toHaveAttribute('aria-busy', 'false');
  await expect(input).toHaveValue('');
  await expect(page.getByRole('complementary', { name: 'Agent chat' }).getByRole('alert')).toHaveCount(0);
}
