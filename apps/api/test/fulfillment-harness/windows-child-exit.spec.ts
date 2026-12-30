import { ChildProcess } from 'node:child_process';
import { confirmWindowsChildExit } from './bootstrap';

describe('Windows child shutdown acknowledgement', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('accepts the original child closing after a delayed termination notification', async () => {
    const child = new ChildProcess();
    const result = confirmWindowsChildExit(child);
    await jest.advanceTimersByTimeAsync(9000);
    expect(child.listenerCount('close')).toBe(1);
    Object.defineProperty(child, 'exitCode', { value: 1 });
    child.emit('close', 1, null);
    await expect(result).resolves.toBe(true);
    expect(child.listenerCount('close')).toBe(0);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('reports a leak when the child remains alive after the shutdown deadline', async () => {
    const child = new ChildProcess();
    const result = confirmWindowsChildExit(child);
    await jest.advanceTimersByTimeAsync(10000);
    await expect(result).resolves.toBe(false);
    expect(child.listenerCount('close')).toBe(0);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('requires an exit code or signal from that child even when a close event arrives', async () => {
    const child = new ChildProcess();
    const result = confirmWindowsChildExit(child);
    child.emit('close', null, null);
    await expect(result).resolves.toBe(false);
    expect(jest.getTimerCount()).toBe(0);
  });
});
