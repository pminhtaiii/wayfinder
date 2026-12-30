import { spawn } from 'node:child_process';
import path from 'node:path';
import { drainRecovery } from './drain-recovery';

it('steps the owned child recovery clock and awaits due work within the job budget', async () => {
  const runId = 'clock-contract';
  const child = spawn(
    process.execPath,
    [
      '-r',
      require.resolve('tsx/cjs'),
      '-r',
      path.join(__dirname, 'controlled-clock.cjs'),
      '-e',
      `
      const { recoveryClock } = require('./src/payment-fulfillment/recovery-clock');
      const jobs = [
        { id: 'first', nextReconcileAt: null },
        { id: 'second', nextReconcileAt: new Date(Date.now() + 600000) },
      ];
      let stopped = false;
      process.emit('fulfillment:ready', {
        nextRecoveryJob: async () => jobs[0],
        inspect: async (id) => {
          if (!stopped || id !== jobs[0].id || jobs[0].nextReconcileAt > recoveryClock.now())
            throw Error('Invalid manual tick');
          await new Promise(resolve => setImmediate(resolve));
          jobs.shift();
          return { outcome: 'pending' };
        },
      }, {
        deleteInterval: name => {
          if (stopped || name !== 'fulfillment-reconciliation') throw Error('Unexpected timer');
          stopped = true;
        },
      });
    `,
    ],
    {
      cwd: path.resolve(__dirname, '../..'),
      env: { ...process.env, NODE_ENV: 'test', FULFILLMENT_HARNESS_RUN_ID: runId },
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    },
  );
  const stripe = { advanceClock: jest.fn().mockResolvedValue(undefined) };
  const step = (ms: number, max: number) => drainRecovery(runId, [{ child }], stripe, ms, max);
  try {
    await expect(step(0, 1)).resolves.toEqual({
      executedJobIds: ['first'],
      nextDueAt: expect.any(Date),
      exceededBudget: false,
    });
    await expect(step(900000, 0)).resolves.toEqual({
      executedJobIds: [],
      nextDueAt: expect.any(Date),
      exceededBudget: true,
    });
    await expect(step(0, 1)).resolves.toEqual({
      executedJobIds: ['second'],
      nextDueAt: null,
      exceededBudget: false,
    });
    expect(stripe.advanceClock).toHaveBeenCalledTimes(1);
    expect(stripe.advanceClock).toHaveBeenCalledWith(runId, 900000);
  } finally {
    child.kill();
  }
}, 45000);

it('refuses to report an empty drain without an owned controlled API', async () => {
  const stripe = { advanceClock: jest.fn() };
  await expect(drainRecovery('missing', [], stripe, 1, 1)).rejects.toThrow('owned controlled API');
  expect(stripe.advanceClock).not.toHaveBeenCalled();
});
