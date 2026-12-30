import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { DrainResult } from './scheduler';
import type { StripeSimulator } from './simulator-types';

export async function drainRecovery(
  runId: string,
  children: Iterable<{ child: ChildProcess }>,
  stripe: Pick<StripeSimulator, 'advanceClock'>,
  milliseconds: number,
  maxJobs: number,
): Promise<DrainResult> {
  if (
    !Number.isSafeInteger(milliseconds) ||
    milliseconds < 0 ||
    milliseconds > 86400000 ||
    !Number.isSafeInteger(maxJobs) ||
    maxJobs < 0 ||
    maxJobs > 1000
  )
    throw new RangeError('Invalid recovery clock advance or job budget');
  const apis = [...children].filter(
    ({ child }) =>
      child.connected && child.spawnargs.includes(path.join(__dirname, 'controlled-clock.cjs')),
  );
  if (apis.length !== 1) throw Error('Expected one owned controlled API');
  const api = apis[0].child;
  if (milliseconds) await stripe.advanceClock(runId, milliseconds);
  const requestId = randomUUID();
  return new Promise<DrainResult>((resolve, reject) => {
    const timeout = setTimeout(failed, 30000);
    function cleanup() {
      clearTimeout(timeout);
      api.off('message', received);
      api.off('disconnect', failed);
    }
    function failed() {
      cleanup();
      reject(Error('Controlled API could not drain reconciliation'));
    }
    function received(message: unknown) {
      if (
        !message ||
        typeof message !== 'object' ||
        !('requestId' in message) ||
        message.requestId !== requestId
      )
        return;
      cleanup();
      if (
        !('executedJobIds' in message) ||
        !Array.isArray(message.executedJobIds) ||
        !('nextDueAt' in message) ||
        !('exceededBudget' in message) ||
        typeof message.exceededBudget !== 'boolean'
      )
        return failed();
      resolve({
        executedJobIds: message.executedJobIds,
        nextDueAt: message.nextDueAt === null ? null : new Date(String(message.nextDueAt)),
        exceededBudget: message.exceededBudget,
      });
    }
    api.on('message', received);
    api.once('disconnect', failed);
    api.send({ type: 'drain', requestId, runId, milliseconds, maxJobs }, (error) => {
      if (error) failed();
    });
  });
}
