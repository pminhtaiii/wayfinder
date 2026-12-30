import { randomUUID } from 'crypto';
import { Logger } from '@nestjs/common';
import { CacheService } from '@/cache/cache.service';

export type ReconciliationPassOutcome = 'SUCCESS' | 'ERROR';
export interface ClusterPassState {
  outcome: ReconciliationPassOutcome;
  consecutiveErrors: number;
  timestamp: number;
}

export const REDIS_COUNTER_PREFIX = 'metrics:booking_projection:counter:';
export const REDIS_LATENCY_PREFIX = 'metrics:booking_projection:latency:';
export const REDIS_LATEST_PASS_STATE_KEY = 'metrics:booking_projection:latest_pass_state';
export const REDIS_CONSECUTIVE_ERRORS_KEY = 'metrics:booking_projection:consecutive_errors';
export const REDIS_LATEST_PASS_STATE_LOCK_KEY = `${REDIS_LATEST_PASS_STATE_KEY}:lock`;
export const LATEST_PASS_STATE_LOCK_TTL_SECONDS = 30;
export const LATEST_PASS_STATE_LOCK_HEARTBEAT_MS = 10_000;
const LATEST_PASS_STATE_LOCK_MAX_WAIT_MS = 1000;
const LATEST_PASS_STATE_LOCK_RETRY_DELAY_MS = 5;
export class ProjectionPassState {
  private latestPassStateUpdateTail: Promise<void> = Promise.resolve();
  constructor(
    private readonly logger: Logger,
    private readonly cacheService?: CacheService,
  ) {}
  private async acquireLatestPassStateRedisLock(): Promise<() => Promise<void>> {
    if (!this.cacheService) {
      return async () => undefined;
    }

    const ownerToken = randomUUID();
    const deadline = Date.now() + LATEST_PASS_STATE_LOCK_MAX_WAIT_MS;
    let acquired = false;

    while (Date.now() < deadline) {
      acquired = await this.cacheService.acquireLock(
        REDIS_LATEST_PASS_STATE_LOCK_KEY,
        ownerToken,
        LATEST_PASS_STATE_LOCK_TTL_SECONDS,
      );
      if (acquired) {
        break;
      }

      await new Promise<void>((resolve) => {
        setTimeout(resolve, LATEST_PASS_STATE_LOCK_RETRY_DELAY_MS);
      });
    }

    if (!acquired) {
      throw new Error('Timed out acquiring latest pass state lock');
    }

    let renewalTimer: NodeJS.Timeout | null = setInterval(() => {
      this.cacheService
        ?.renewLock(
          REDIS_LATEST_PASS_STATE_LOCK_KEY,
          ownerToken,
          LATEST_PASS_STATE_LOCK_TTL_SECONDS,
        )
        .catch((err: unknown) => {
          const errMsg = err instanceof Error ? err.message : String(err);
          this.logger.warn(`Failed to renew latest pass state lock: ${errMsg}`);
        });
    }, LATEST_PASS_STATE_LOCK_HEARTBEAT_MS);
    renewalTimer.unref();

    return async (): Promise<void> => {
      if (renewalTimer) {
        clearInterval(renewalTimer);
        renewalTimer = null;
      }
      try {
        const released = await this.cacheService?.releaseLock(
          REDIS_LATEST_PASS_STATE_LOCK_KEY,
          ownerToken,
        );
        if (released === false) {
          this.logger.warn(
            `Latest pass state lock was lost before release for owner ${ownerToken}`,
          );
        }
      } catch (err: unknown) {
        const errMsg = err instanceof Error ? err.message : String(err);
        this.logger.warn(`Failed to release latest pass state lock: ${errMsg}`);
      }
    };
  }

  async persistLatestPassState(
    outcome: ReconciliationPassOutcome,
    amount: number,
    passTimestamp: number,
  ): Promise<void> {
    if (!this.cacheService) {
      return;
    }

    const previousUpdate = this.latestPassStateUpdateTail;
    let releaseLocalUpdate: (() => void) | undefined;
    this.latestPassStateUpdateTail = new Promise<void>((resolve) => {
      releaseLocalUpdate = resolve;
    });
    await previousUpdate;

    let releaseRedisLock: (() => Promise<void>) | undefined;
    try {
      releaseRedisLock = await this.acquireLatestPassStateRedisLock();
      const existing = await this.cacheService.get(REDIS_LATEST_PASS_STATE_KEY);
      if (existing) {
        try {
          const parsed = JSON.parse(existing) as ClusterPassState;
          if (parsed.timestamp && parsed.timestamp > passTimestamp) {
            return;
          }
        } catch {
          // Unparseable existing state can be safely replaced by a valid state.
        }
      }

      let consecutiveErrors = 0;
      if (outcome === 'SUCCESS') {
        await this.cacheService.del(REDIS_CONSECUTIVE_ERRORS_KEY);
      } else {
        consecutiveErrors = await this.cacheService.incrby(REDIS_CONSECUTIVE_ERRORS_KEY, amount);
      }

      const state: ClusterPassState = {
        outcome,
        consecutiveErrors,
        timestamp: passTimestamp,
      };
      await this.cacheService.set(REDIS_LATEST_PASS_STATE_KEY, JSON.stringify(state));
    } finally {
      if (releaseRedisLock) {
        await releaseRedisLock();
      }
      releaseLocalUpdate?.();
    }
  }
}
