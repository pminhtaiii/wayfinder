import { Logger } from '@nestjs/common';
import { AuditService } from '@/audit/audit.service';
import {
  createChatTelemetryEvent,
  emitChatTelemetry,
  type ChatTelemetryContext,
  type ChatTelemetryOperation,
} from '@/common/observability/chat-observability';

export class HandoffTelemetry {
  constructor(
    private readonly logger: Logger,
    private readonly auditService?: AuditService,
  ) {}
  async record(
    operation: ChatTelemetryOperation,
    status: string,
    latencyMs: number,
    context: ChatTelemetryContext,
    userId: string,
    metadata: Record<string, unknown>,
  ): Promise<void> {
    try {
      const event = createChatTelemetryEvent(operation, status, latencyMs, context, metadata);
      emitChatTelemetry(this.logger, event);

      if (this.auditService) {
        const auditWrite = this.auditService.createLog(null, {
          userId,
          action:
            operation === 'handoff_create'
              ? 'chat_handoff_created'
              : operation === 'handoff_resolve'
                ? 'chat_handoff_resolved'
                : operation === 'handoff_claim_conflict'
                  ? 'chat_handoff_conflict'
                  : 'chat_handoff_replay',
          resourceType: 'ChatHandoff',
          resourceId: null,
          metadata: {
            operation: event.operation,
            metric: event.metric,
            status: event.status,
            latency_ms: event.latency_ms,
            ...event.metadata,
          },
          traceId: event.trace_id,
          correlationId: event.correlation_id,
        });
        void Promise.resolve(auditWrite).catch((err) => {
          this.logger.warn(
            `[recordTelemetry] chat_handoff_telemetry_failed: ${err instanceof Error ? err.message : 'unknown'}`,
          );
        });
      }
    } catch (err) {
      // Telemetry must never change the handoff result or expose raw failures.
      this.logger.warn(
        `[recordTelemetry] chat_handoff_telemetry_failed: ${err instanceof Error ? err.message : 'unknown'}`,
      );
    }
  }
}
