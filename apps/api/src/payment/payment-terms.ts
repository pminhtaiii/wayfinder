import { BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

function majorUnitsToMinorBigInt(amount: string): bigint {
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(amount);
  if (!match) {
    throw new BadRequestException('Invalid authoritative payment amount');
  }

  const fractional = (match[2] ?? '').padEnd(2, '0');
  return BigInt(match[1]) * 100n + BigInt(fractional || '0');
}

export function majorUnitsToMinor(amount: string): number {
  const minor = majorUnitsToMinorBigInt(amount);
  if (minor > 2_147_483_647n) {
    throw new BadRequestException('Authoritative payment amount is too large');
  }

  return parseInt(minor.toString(), 10);
}

export function authoritativeAmountsEqual(
  persisted: Prisma.Decimal | string | null,
  validated: string,
): boolean {
  if (persisted === null) {
    return false;
  }

  try {
    return majorUnitsToMinorBigInt(String(persisted)) === majorUnitsToMinorBigInt(validated);
  } catch {
    return false;
  }
}

export function isValidClientSecretForIntent(
  clientSecret: unknown,
  intentId: string | null,
): boolean {
  if (typeof clientSecret !== 'string' || typeof intentId !== 'string') {
    return false;
  }
  const trimmedSecret = clientSecret.trim();
  const trimmedId = intentId.trim();
  if (!trimmedId.startsWith('pi_') || trimmedSecret.length === 0) {
    return false;
  }
  const prefix = `${trimmedId}_secret_`;
  if (!trimmedSecret.startsWith(prefix)) {
    return false;
  }
  const secretPart = trimmedSecret.slice(prefix.length);
  return /^[A-Za-z0-9_-]+$/.test(secretPart);
}
