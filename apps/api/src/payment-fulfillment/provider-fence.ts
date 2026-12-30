import { ConflictException } from '@nestjs/common';

export function requireApplied<T>(
  result: { kind: 'APPLIED'; value: T } | { kind: 'FENCED_OUT' },
): T {
  if (result.kind === 'FENCED_OUT') {
    throw new ConflictException('Workflow claim is no longer active');
  }
  return result.value;
}
