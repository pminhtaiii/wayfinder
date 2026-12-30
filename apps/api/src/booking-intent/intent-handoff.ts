import { createHash } from 'crypto';
import { ConflictException, HttpException, HttpStatus, Logger } from '@nestjs/common';
import { FlightOffer, Prisma } from '@prisma/client';
import { CreateIntentDto } from './dto/create-intent.dto';
import { ChatHandoffService } from '@/chat-handoff/chat-handoff.service';
import {
  createChatTelemetryEvent,
  emitChatTelemetry,
} from '@/common/observability/chat-observability';

type HandoffFastFailReservation = {
  token: string;
  reservationId: string;
};

type ClaimedHandoffForIntent = {
  id: string;
  chatSessionId: string;
  flightOfferId: string;
  flightOffer?: FlightOffer;
};

export type IntentContext = {
  ipAddress?: string;
  traceId?: string;
  correlationId?: string;
  allowLegacy?: boolean;
  handoffFastFailReservation?: HandoffFastFailReservation;
};

export async function acquireIntentHandoff(
  chatHandoffService: ChatHandoffService | undefined,
  logger: Logger,
  userId: string,
  dto: CreateIntentDto,
  context: IntentContext | undefined,
  startedAt: number,
) {
  let targetFlightOfferId = dto.flightOfferId;
  let handoff: ClaimedHandoffForIntent | null = null;
  let claimToken: string | null = null;
  let claimTokenHash: string | null = null;
  let claimWatchdog: NodeJS.Timeout | null = null;
  let claimLost = false;
  const fastFailReservation = context?.handoffFastFailReservation;

  if (dto.handoffToken) {
    if (!chatHandoffService) {
      throw new HttpException(
        { code: 'FEATURE_DISABLED', message: 'Chat handoff is disabled' },
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }
    const ttlMs = 30000;
    if (typeof chatHandoffService.resolveAndAcquireClaim === 'function') {
      const claimedHandoff = await chatHandoffService.resolveAndAcquireClaim(
        dto.handoffToken,
        userId,
        ttlMs,
        {
          traceId: context?.traceId,
          correlationId: context?.correlationId,
        },
      );
      handoff = claimedHandoff.handoff;
      targetFlightOfferId = handoff.flightOfferId;
      claimToken = claimedHandoff.claimToken;
      claimTokenHash = createHash('sha256').update(claimToken).digest('hex');
    } else {
      handoff = await chatHandoffService.resolve(dto.handoffToken, userId, {
        traceId: context?.traceId,
        correlationId: context?.correlationId,
      });
      targetFlightOfferId = handoff.flightOfferId;

      claimToken = await chatHandoffService.acquireClaim(handoff.id, userId, ttlMs);
      claimTokenHash = createHash('sha256').update(claimToken).digest('hex');
    }

    const claimedHandoffId = handoff.id;

    claimWatchdog = setInterval(async () => {
      try {
        if (!claimLost) {
          await chatHandoffService!.refreshClaim(claimedHandoffId, claimToken!, ttlMs);
        }
      } catch {
        claimLost = true;
        if (claimWatchdog) clearInterval(claimWatchdog);
      }
    }, 10000);
    claimWatchdog.unref?.();
  }

  function reportConflict() {
    try {
      const conflictEvent = createChatTelemetryEvent(
        'handoff_claim_conflict',
        'conflict',
        Date.now() - startedAt,
        { traceId: context?.traceId, correlationId: context?.correlationId },
        { outcome: 'conflict' },
      );
      emitChatTelemetry(logger, conflictEvent);
    } catch (_) {}
  }
  return {
    targetFlightOfferId,
    handoff,
    get lost() {
      return claimLost;
    },
    async consume(tx: Prisma.TransactionClient, intentId: string) {
      if (!handoff || !claimTokenHash) return;
      if (claimLost) {
        reportConflict();
        throw new ConflictException({ code: 'CLAIM_LOST', message: 'Handoff claim was lost' });
      }
      const updateResult = await tx.chatHandoff.updateMany({
        where: {
          id: handoff.id,
          userId,
          chatSessionId: handoff.chatSessionId,
          claimTokenHash,
          consumedAt: null,
          claimExpiresAt: { gt: new Date() },
          expiresAt: { gt: new Date() },
          chatSession: {
            userId,
            deletedAt: null,
          },
        },
        data: {
          consumedAt: new Date(),
          consumedByBookingIntentId: intentId,
          updatedAt: new Date(),
        },
      });

      if (updateResult.count === 0) {
        reportConflict();
        throw new ConflictException('Claim lost or expired before completion');
      }
    },
    async release(isSuccess: boolean) {
      if (claimWatchdog) clearInterval(claimWatchdog);
      if (fastFailReservation && chatHandoffService) {
        chatHandoffService.releaseInFlight(
          fastFailReservation.token,
          userId,
          fastFailReservation.reservationId,
        );
      }
      if (!isSuccess && handoff && claimToken && chatHandoffService) {
        try {
          await chatHandoffService.releaseClaim(handoff.id, claimToken);
        } catch {
          logger.error('chat_handoff_claim_release_failed');
        }
      }
    },
  };
}
