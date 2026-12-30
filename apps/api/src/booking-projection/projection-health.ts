import { Logger } from '@nestjs/common';
import { CacheService } from '@/cache/cache.service';
import { PrismaService } from '@/prisma/prisma.service';

import type { BookingProjectionMetrics } from './booking-projection.metrics';
import {
  type ClusterPassState,
  REDIS_COUNTER_PREFIX,
  REDIS_LATENCY_PREFIX,
  REDIS_LATEST_PASS_STATE_KEY,
  REDIS_CONSECUTIVE_ERRORS_KEY,
} from './projection-pass-state';
export interface ProjectionDurationStats {
  count: number;
  min: number;
  max: number;
  avg: number;
  p50: number;
  p90: number;
  p95: number;
  p99: number;
}

export interface BookingProjectionHealthSnapshot {
  status: 'ok' | 'degraded';
  dependencies: {
    database: 'up' | 'down';
    redis: 'up' | 'down';
  };
  metrics: {
    reconciliation: {
      passes: {
        success: number;
        error: number;
      };
      candidates: {
        staleFound: number;
        repaired: number;
        failed: number;
        skipped: number;
        current: number;
      };
      duration: ProjectionDurationStats;
    };
    failures: Record<string, number>;
    events: Record<string, number>;
  };
}

function calculatePercentile(sorted: number[], percentile: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.ceil((percentile / 100) * sorted.length) - 1;
  return sorted[Math.max(0, Math.min(sorted.length - 1, index))];
}

export function computeDurationStats(samples: number[]): ProjectionDurationStats {
  if (samples.length === 0) {
    return {
      count: 0,
      p50: 0,
      p90: 0,
      p95: 0,
      p99: 0,
      min: 0,
      max: 0,
      avg: 0,
    };
  }

  const sorted = [...samples].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, val) => acc + val, 0);

  return {
    count: sorted.length,
    p50: calculatePercentile(sorted, 50),
    p90: calculatePercentile(sorted, 90),
    p95: calculatePercentile(sorted, 95),
    p99: calculatePercentile(sorted, 99),
    min: sorted[0],
    max: sorted[sorted.length - 1],
    avg: Math.round((sum / sorted.length) * 100) / 100,
  };
}

export async function readProjectionHealth(
  local: BookingProjectionMetrics,
  logger: Logger,
  cacheService?: CacheService,
  prisma?: PrismaService,
): Promise<BookingProjectionHealthSnapshot> {
  let dbStatus: 'up' | 'down' = 'up';
  if (prisma) {
    try {
      await prisma.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe('SET LOCAL statement_timeout = 500');
          await tx.$queryRaw`SELECT 1`;
        },
        {
          maxWait: 500,
          timeout: 500,
        },
      );
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : String(err);
      logger.error(`Database health check failed in projection metrics: ${errMsg}`);
      dbStatus = 'down';
    }
  }

  let redisStatus: 'up' | 'down' = 'up';
  if (cacheService) {
    try {
      redisStatus = await cacheService.checkHealth();
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : String(err);
      logger.warn(`Redis health check failed in projection metrics: ${errMsg}`);
      redisStatus = 'down';
    }
  }

  let passSuccess = local.getReconciliationPassTotal('SUCCESS');
  let passError = local.getReconciliationPassTotal('ERROR');
  let staleFound = local.getReconciliationStaleFoundTotal();
  let repaired = local.getReconciliationRepairedTotal();
  let failed = local.getReconciliationFailedTotal();
  let skipped = local.getReconciliationSkippedTotal();
  let current = local.getReconciliationCurrentTotal();

  const failures = local.getFailureTotals();
  const events: Record<string, number> = local.getAllEventTotals();

  if (cacheService && redisStatus === 'up') {
    try {
      const counterKeys = await cacheService.keys(`${REDIS_COUNTER_PREFIX}*`);
      for (const key of counterKeys) {
        const val = await cacheService.get(key);
        if (val === null) continue;
        const num = parseInt(val, 10) || 0;
        const subKey = key.slice(REDIS_COUNTER_PREFIX.length);

        if (subKey === 'reconciliation:pass:success') {
          passSuccess = Math.max(passSuccess, num);
        } else if (subKey === 'reconciliation:pass:error') {
          passError = Math.max(passError, num);
        } else if (subKey === 'reconciliation:stale_found') {
          staleFound = Math.max(staleFound, num);
        } else if (subKey === 'reconciliation:repaired') {
          repaired = Math.max(repaired, num);
        } else if (subKey === 'reconciliation:failed') {
          failed = Math.max(failed, num);
        } else if (subKey === 'reconciliation:skipped') {
          skipped = Math.max(skipped, num);
        } else if (subKey === 'reconciliation:current') {
          current = Math.max(current, num);
        } else if (subKey.startsWith('failure:')) {
          const errorType = subKey.slice('failure:'.length);
          failures[errorType] = Math.max(failures[errorType] ?? 0, num);
        } else if (subKey.startsWith('events:')) {
          const eventKey = subKey.slice('events:'.length);
          events[eventKey] = Math.max(events[eventKey] ?? 0, num);
        }
      }
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : String(err);
      logger.warn(`Failed to merge distributed counters from cache: ${errMsg}`);
    }
  }

  let durationStats = local.getReconciliationDurationStats();
  if (cacheService && redisStatus === 'up') {
    try {
      const rawSamples = await cacheService.lrange(
        `${REDIS_LATENCY_PREFIX}reconciliation_duration_ms`,
        0,
        -1,
      );
      if (rawSamples && rawSamples.length > 0) {
        const samples = rawSamples.map((s) => parseInt(s, 10)).filter((n) => !isNaN(n));
        if (samples.length > 0) {
          durationStats = computeDurationStats(samples);
        }
      }
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : String(err);
      logger.warn(`Failed to read reconciliation duration from cache: ${errMsg}`);
    }
  }

  let effectiveOutcome = local.getLastPassOutcome();
  let effectiveConsecutiveErrors = local.getConsecutivePassErrors();
  if (cacheService && redisStatus === 'up') {
    try {
      const [rawState, rawConsecutive] = await Promise.all([
        cacheService.get(REDIS_LATEST_PASS_STATE_KEY),
        cacheService.get(REDIS_CONSECUTIVE_ERRORS_KEY),
      ]);
      if (rawState) {
        try {
          const parsed = JSON.parse(rawState) as ClusterPassState;
          if (parsed && parsed.outcome) {
            effectiveOutcome = parsed.outcome;
            effectiveConsecutiveErrors = parsed.consecutiveErrors ?? 0;
          }
        } catch {
          // unparseable state
        }
      }
      if (rawConsecutive !== null && rawConsecutive !== undefined) {
        const parsedConsecutive = parseInt(rawConsecutive, 10);
        if (!isNaN(parsedConsecutive)) {
          effectiveConsecutiveErrors = parsedConsecutive;
        }
      }
      if (effectiveOutcome === 'SUCCESS') {
        effectiveConsecutiveErrors = 0;
      }
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : String(err);
      logger.warn(`Failed to read cluster pass state from cache: ${errMsg}`);
    }
  }

  const isDegraded =
    dbStatus === 'down' ||
    redisStatus === 'down' ||
    effectiveConsecutiveErrors >= 3 ||
    effectiveOutcome === 'ERROR';

  return {
    status: isDegraded ? 'degraded' : 'ok',
    dependencies: {
      database: dbStatus,
      redis: redisStatus,
    },
    metrics: {
      reconciliation: {
        passes: {
          success: passSuccess,
          error: passError,
        },
        candidates: {
          staleFound,
          repaired,
          failed,
          skipped,
          current,
        },
        duration: durationStats,
      },
      failures,
      events,
    },
  };
}
