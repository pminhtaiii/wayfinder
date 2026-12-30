import {
  BadRequestException,
  ConflictException,
  GoneException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '@/prisma/prisma.service';
import { AuditService } from '@/audit/audit.service';
import { FLIGHT_SEARCH_PORT, type FlightSearchPort } from '@/supplier/search/flight-search.port';
import {
  type ChatTelemetryContext,
  type ChatTelemetryOperation,
} from '@/common/observability/chat-observability';
import { CreateChatHandoffDto } from './dto/create-chat-handoff.dto';
import { ChatHandoffResponseDto } from './dto/chat-handoff-response.dto';
import { ChatHandoffTokenService } from './chat-handoff-token.service';
import { SelectionAttestationService } from '@/agent-gateway/selection-attestation.service';
import { Prisma } from '@prisma/client';
import * as crypto from 'crypto';

import { HandoffIssuance } from './handoff-issuance';
import { HandoffOfferCache } from './handoff-offer-cache';
import { HandoffTelemetry } from './handoff-telemetry';
import { type ChatHandoffSafeResolveResponse, resolveSafeOffer } from './handoff-display';
export {
  type AttestationPayload,
  type AttestationOffer,
  type ChatHandoffSafeResolveResponse,
  firstFlightSegment,
  lastFlightSegment,
  handoffPassengers,
} from './handoff-display';

type InFlightReservation = {
  reservationId: string;
  expiresAt: number;
};

type ClaimedHandoffRow = {
  id: string;
  userId: string;
  chatSessionId: string;
  flightOfferId: string;
  tokenHash: string;
  tokenKeyVersion: number;
  expiresAt: Date;
  consumedAt: Date | null;
};

export type ResolvedChatHandoff = Prisma.ChatHandoffGetPayload<{
  include: {
    chatSession: {
      select: {
        userId: true;
        deletedAt: true;
      };
    };
  };
}>;

@Injectable()
export class ChatHandoffService {
  private readonly logger = new Logger(ChatHandoffService.name);
  private readonly activeClaimAttempts = new Map<
    string,
    Promise<{ handoff: ResolvedChatHandoff; claimToken: string }>
  >();
  private readonly claimedTokens = new Map<string, number>();
  private readonly inFlightClaims = new Map<string, InFlightReservation>();
  private readonly flightOfferCache = new HandoffOfferCache();
  private readonly issuance: HandoffIssuance;
  private readonly telemetry: HandoffTelemetry;
  constructor(
    private readonly prisma: PrismaService,
    private readonly configService: ConfigService,
    private readonly tokenService: ChatHandoffTokenService,
    selectionAttestationService: SelectionAttestationService,
    @Inject(FLIGHT_SEARCH_PORT) private readonly flightSearchPort: FlightSearchPort,
    @Optional() auditService?: AuditService,
  ) {
    this.telemetry = new HandoffTelemetry(this.logger, auditService);
    this.issuance = new HandoffIssuance(
      prisma,
      configService,
      tokenService,
      selectionAttestationService,
      flightSearchPort,
      this.logger,
      this.flightOfferCache,
      this.telemetry,
    );
  }

  isClaimed(token: string, userId?: string): boolean {
    if (!token || typeof token !== 'string' || !token.startsWith('chk_handoff_')) return false;
    const tokenHash = this.tokenService.hashToken(token);
    const attemptKey = userId ? `${userId}:${tokenHash}` : tokenHash;
    const claimedUntil =
      this.claimedTokens.get(attemptKey) ??
      (userId ? this.claimedTokens.get(tokenHash) : undefined);
    const inFlight =
      this.inFlightClaims.get(attemptKey) ??
      (userId ? this.inFlightClaims.get(tokenHash) : undefined);
    return (
      (claimedUntil !== undefined && claimedUntil > Date.now()) ||
      (inFlight !== undefined && inFlight.expiresAt > Date.now()) ||
      this.activeClaimAttempts.has(attemptKey)
    );
  }

  tryAcquireInFlight(token: string, userId?: string, ttlMs = 30000): string | null {
    if (!token || typeof token !== 'string' || !token.startsWith('chk_handoff_'))
      return crypto.randomUUID();
    const tokenHash = this.tokenService.hashToken(token);
    const attemptKey = userId ? `${userId}:${tokenHash}` : tokenHash;
    const now = Date.now();
    const claimedUntil =
      this.claimedTokens.get(attemptKey) ??
      (userId ? this.claimedTokens.get(tokenHash) : undefined);
    const inFlight =
      this.inFlightClaims.get(attemptKey) ??
      (userId ? this.inFlightClaims.get(tokenHash) : undefined);

    if (
      (claimedUntil !== undefined && claimedUntil > now) ||
      (inFlight !== undefined && inFlight.expiresAt > now) ||
      this.activeClaimAttempts.has(attemptKey) ||
      (userId && this.activeClaimAttempts.has(tokenHash))
    ) {
      return null;
    }

    if (this.inFlightClaims.size >= 1000) {
      for (const [key, val] of this.inFlightClaims.entries()) {
        if (val.expiresAt <= now) this.inFlightClaims.delete(key);
      }
    }
    if (this.claimedTokens.size >= 1000) {
      for (const [key, val] of this.claimedTokens.entries()) {
        if (val <= now) this.claimedTokens.delete(key);
      }
    }

    const reservationId = crypto.randomUUID();
    const reservation = { reservationId, expiresAt: now + ttlMs };
    this.inFlightClaims.set(attemptKey, reservation);
    if (userId) {
      this.inFlightClaims.set(tokenHash, reservation);
    }
    return reservationId;
  }

  releaseInFlight(token: string, userId: string | undefined, reservationId: string): void {
    if (!token || typeof token !== 'string') return;
    const tokenHash = this.tokenService.hashToken(token);
    const keys = userId ? [`${userId}:${tokenHash}`, tokenHash] : [tokenHash];
    for (const key of keys) {
      const reservation = this.inFlightClaims.get(key);
      if (reservation?.reservationId === reservationId) {
        this.inFlightClaims.delete(key);
      }
    }
  }

  /**
   * Creates a new chat handoff claim record (alias for create).
   */
  async createHandoffToken(
    dto: CreateChatHandoffDto,
    context: ChatTelemetryContext = {},
    expectedUserId?: string,
  ): Promise<ChatHandoffResponseDto> {
    return this.create(dto, context, expectedUserId);
  }

  /**
   * Creates a new chat handoff claim record.
   */
  async create(
    dto: CreateChatHandoffDto,
    context: ChatTelemetryContext = {},
    expectedUserId?: string,
  ): Promise<ChatHandoffResponseDto> {
    return this.issuance.create(dto, context, expectedUserId);
  }

  /**
   * Resolves a handoff token (alias for resolve).
   */
  async resolveHandoffToken(
    token: string,
    userId: string,
    context: ChatTelemetryContext = {},
  ): Promise<ResolvedChatHandoff> {
    return this.resolve(token, userId, context);
  }

  /**
   * Resolves a handoff token, binding it to an authenticated user.
   */
  async resolve(
    token: string,
    userId: string,
    context: ChatTelemetryContext = {},
  ): Promise<ResolvedChatHandoff> {
    const startedAt = Date.now();
    const isEnabled = this.configService.get<string>('FEATURE_FLAG_CHAT_HANDOFF_ACCEPT') === 'true';
    if (!isEnabled) {
      throw new ServiceUnavailableException({
        code: 'CHAT_HANDOFF_DISABLED',
        message: 'Chat handoff acceptance is disabled',
      });
    }

    const tokenHash = this.tokenService.hashToken(token);

    const record = await this.prisma.chatHandoff.findUnique({
      where: { tokenHash },
      include: {
        chatSession: {
          select: {
            userId: true,
            deletedAt: true,
          },
        },
      },
    });

    if (!record) {
      throw new NotFoundException({
        code: 'HANDOFF_NOT_FOUND',
        message: 'Handoff not found',
      });
    }

    if (
      record.userId !== userId ||
      record.chatSession.userId !== userId ||
      record.chatSession.deletedAt !== null
    ) {
      throw new NotFoundException({
        code: 'HANDOFF_NOT_FOUND',
        message: 'Handoff not found',
      });
    }

    if (record.expiresAt < new Date()) {
      throw new GoneException({
        code: 'HANDOFF_EXPIRED',
        message: 'Handoff expired',
      });
    }

    const isValid = await this.tokenService.verifyToken(
      token,
      record.tokenHash,
      record.tokenKeyVersion,
    );
    if (!isValid) {
      throw new BadRequestException({
        code: 'HANDOFF_TOKEN_INVALID',
        message: 'Invalid handoff token',
      });
    }

    const operation: ChatTelemetryOperation = record.consumedAt
      ? 'handoff_replay'
      : 'handoff_resolve';
    await this.telemetry.record(
      operation,
      record.consumedAt ? 'replayed' : 'resolved',
      Date.now() - startedAt,
      context,
      userId,
      { outcome: record.consumedAt ? 'already_consumed' : 'resolved' },
    );

    return record;
  }

  async resolveSafe(
    token: string,
    userId: string,
    context: ChatTelemetryContext = {},
  ): Promise<ChatHandoffSafeResolveResponse> {
    const handoff: unknown = await this.resolve(token, userId, context);
    return resolveSafeOffer(handoff, this.prisma, this.tokenService, this.flightSearchPort);
  }

  /**
   * Resolves and claims a handoff for canonical intent creation without
   * producing a durable resolve event for each losing concurrent request.
   */
  async resolveAndAcquireClaim(
    token: string,
    userId: string,
    ttlMs: number,
    context: ChatTelemetryContext = {},
  ): Promise<{ handoff: ResolvedChatHandoff; claimToken: string }> {
    const isEnabled = this.configService.get<string>('FEATURE_FLAG_CHAT_HANDOFF_ACCEPT') === 'true';
    if (!isEnabled) {
      throw new ServiceUnavailableException({
        code: 'CHAT_HANDOFF_DISABLED',
        message: 'Chat handoff acceptance is disabled',
      });
    }

    const tokenHash = token.startsWith('chk_handoff_') ? this.tokenService.hashToken(token) : token;

    const attemptKey = `${userId}:${tokenHash}`;
    const claimedUntil = this.claimedTokens.get(attemptKey);
    if ((claimedUntil && claimedUntil > Date.now()) || this.activeClaimAttempts.has(attemptKey)) {
      throw new ConflictException({ code: 'HANDOFF_IN_PROGRESS', message: 'Handoff in progress' });
    }

    const attempt = this.resolveAndAcquireClaimOnce(tokenHash, userId, ttlMs, context);
    attempt.catch((err) =>
      this.logger.warn(
        `[resolveAndAcquireClaim] In-flight attempt failed: ${err instanceof Error ? err.message : 'unknown'}`,
      ),
    );
    this.activeClaimAttempts.set(attemptKey, attempt);
    try {
      const result = await attempt;
      this.claimedTokens.set(attemptKey, Date.now() + ttlMs);
      return result;
    } finally {
      if (this.activeClaimAttempts.get(attemptKey) === attempt) {
        this.activeClaimAttempts.delete(attemptKey);
      }
    }
  }

  private async resolveAndAcquireClaimOnce(
    tokenHash: string,
    userId: string,
    ttlMs: number,
    context: ChatTelemetryContext,
  ): Promise<{ handoff: ResolvedChatHandoff; claimToken: string }> {
    const startedAt = Date.now();
    const claimToken = crypto.randomUUID();
    const claimTokenHash = this.tokenService.hashToken(claimToken);
    const now = new Date();
    const claimExpiresAt = new Date(now.getTime() + ttlMs);
    const claimRecoverAfter = new Date(now.getTime() + ttlMs + 5000);

    let claimed: ClaimedHandoffRow | null = null;
    try {
      const claimedRows = await this.prisma.$queryRaw<ClaimedHandoffRow[]>`
        UPDATE "chat_handoffs"
        SET "claimedAt" = ${now},
            "claimTokenHash" = ${claimTokenHash},
            "claimExpiresAt" = ${claimExpiresAt},
            "claimRecoverAfter" = ${claimRecoverAfter}
        WHERE "tokenHash" = ${tokenHash}
          AND "userId" = ${userId}
          AND "consumedAt" IS NULL
          AND "expiresAt" > ${now}
          AND ("claimRecoverAfter" IS NULL OR "claimRecoverAfter" <= ${now})
          AND EXISTS (
            SELECT 1
            FROM "chat_sessions"
            WHERE "chat_sessions"."id" = "chat_handoffs"."chatSessionId"
              AND "chat_sessions"."userId" = ${userId}
              AND "chat_sessions"."deletedAt" IS NULL
          )
        RETURNING "id", "userId", "chatSessionId", "flightOfferId", "tokenHash", "tokenKeyVersion", "expiresAt", "consumedAt"
      `;
      if (claimedRows.length > 0) {
        claimed = claimedRows[0];
      }
    } catch (error) {
      this.logger.error(
        `[resolveAndAcquireClaimOnce] chat_handoff_claim_query_failed: ${error instanceof Error ? error.message : 'unknown'}`,
      );
      throw error;
    }

    if (!claimed) {
      void this.telemetry
        .record('handoff_claim_conflict', 'conflict', Date.now() - startedAt, context, userId, {
          outcome: 'conflict',
        })
        .catch(() => {});
      const handoffRecord = await this.prisma.chatHandoff.findFirst({
        where: { tokenHash, userId },
        include: { chatSession: { select: { deletedAt: true } } },
      });
      if (handoffRecord?.chatSession?.deletedAt) {
        throw new ConflictException({
          code: 'CHAT_SESSION_DELETED',
          message: 'Chat session was deleted',
        });
      }
      throw new ConflictException({ code: 'HANDOFF_IN_PROGRESS', message: 'Handoff in progress' });
    }

    let flightOffer = this.flightOfferCache.get(claimed.flightOfferId);
    if (!flightOffer) {
      try {
        const loadedFlightOffer = await this.prisma.flightOffer.findUnique({
          where: { id: claimed.flightOfferId },
        });
        if (loadedFlightOffer) {
          flightOffer = loadedFlightOffer;
          this.flightOfferCache.set(claimed.flightOfferId, loadedFlightOffer);
        }
      } catch (err) {
        this.logger.warn(
          `[resolveAndAcquireClaimOnce] chat_handoff_offer_lookup_failed: ${err instanceof Error ? err.message : 'unknown'}`,
        );
      }
    }

    const handoff = {
      ...claimed,
      ...(flightOffer ? { flightOffer } : {}),
      chatSession: { userId, deletedAt: null },
    } as unknown as ResolvedChatHandoff;

    this.telemetry
      .record('handoff_resolve', 'resolved', Date.now() - startedAt, context, userId, {
        outcome: 'resolved',
      })
      .catch((err) =>
        this.logger.warn(
          `[resolveAndAcquireClaimOnce] chat_handoff_telemetry_failed: ${err instanceof Error ? err.message : 'unknown'}`,
        ),
      );

    return { handoff, claimToken };
  }

  /**
   * Acquires a temporary claim over a handoff record to prevent concurrent checkouts.
   */
  async acquireClaim(
    handoffId: string,
    userId: string,
    ttlMs: number,
    context: ChatTelemetryContext = {},
  ): Promise<string> {
    const claimToken = await this.tryAcquireClaim(handoffId, userId, ttlMs);
    if (!claimToken) {
      void this.telemetry
        .record('handoff_claim_conflict', 'conflict', 0, context, userId, {
          outcome: 'conflict',
        })
        .catch(() => {});
      throw new ConflictException('Failed to acquire handoff claim');
    }
    return claimToken;
  }

  private async tryAcquireClaim(
    handoffId: string,
    userId: string,
    ttlMs: number,
  ): Promise<string | null> {
    const claimToken = crypto.randomUUID();
    const claimTokenHash = this.tokenService.hashToken(claimToken);
    const now = new Date();
    const claimExpiresAt = new Date(now.getTime() + ttlMs);
    const claimRecoverAfter = new Date(now.getTime() + ttlMs + 5000); // 5s recovery buffer

    const claimed = await this.prisma.$transaction(async (tx) => {
      const unlockedHandoffs = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT "id"
        FROM "chat_handoffs"
        WHERE "id" = ${handoffId}
          AND "userId" = ${userId}
          AND "consumedAt" IS NULL
          AND "expiresAt" > ${now}
          AND ("claimRecoverAfter" IS NULL OR "claimRecoverAfter" <= ${now})
          AND EXISTS (
            SELECT 1
            FROM "chat_sessions"
            WHERE "chat_sessions"."id" = "chat_handoffs"."chatSessionId"
              AND "chat_sessions"."userId" = ${userId}
              AND "chat_sessions"."deletedAt" IS NULL
          )
        FOR UPDATE SKIP LOCKED
      `;

      if (unlockedHandoffs.length === 0) {
        return false;
      }

      const result = await tx.chatHandoff.updateMany({
        where: {
          id: handoffId,
          userId,
          consumedAt: null,
          expiresAt: { gt: now },
          OR: [{ claimRecoverAfter: null }, { claimRecoverAfter: { lte: now } }],
        },
        data: {
          claimedAt: now,
          claimTokenHash,
          claimExpiresAt,
          claimRecoverAfter,
        },
      });

      return result.count === 1;
    });

    return claimed ? claimToken : null;
  }

  /**
   * Refreshes an existing claim to extend its TTL.
   */
  async refreshClaim(handoffId: string, claimToken: string, ttlMs: number): Promise<void> {
    const claimTokenHash = this.tokenService.hashToken(claimToken);
    const now = new Date();
    const claimExpiresAt = new Date(now.getTime() + ttlMs);
    const claimRecoverAfter = new Date(now.getTime() + ttlMs + 5000);

    const result = await this.prisma.chatHandoff.updateMany({
      where: {
        id: handoffId,
        claimTokenHash,
        consumedAt: null,
        claimExpiresAt: { gt: now },
      },
      data: {
        claimExpiresAt,
        claimRecoverAfter,
      },
    });

    if (result.count === 0) {
      throw new ConflictException('Claim lost or expired');
    }
  }

  /**
   * Releases an existing claim, making the handoff available for others.
   */
  async releaseClaim(handoffId: string, claimToken: string, maxRetries = 3): Promise<void> {
    const claimTokenHash = this.tokenService.hashToken(claimToken);
    const now = new Date();

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        const handoff = await this.prisma.chatHandoff.findUnique({
          where: { id: handoffId },
          select: { userId: true, tokenHash: true },
        });

        const result = await this.prisma.chatHandoff.updateMany({
          where: {
            id: handoffId,
            claimTokenHash,
            consumedAt: null,
            claimExpiresAt: { gt: now },
          },
          data: {
            claimedAt: null,
            claimTokenHash: null,
            claimExpiresAt: null,
            claimRecoverAfter: null,
          },
        });

        if (handoff && result.count > 0) {
          const attemptKey = `${handoff.userId}:${handoff.tokenHash}`;
          this.claimedTokens.delete(attemptKey);
          this.claimedTokens.delete(handoff.tokenHash);
        }
        return;
      } catch (error) {
        if (attempt === maxRetries) throw error;
        await new Promise((resolve) => setTimeout(resolve, 50 * attempt));
      }
    }
  }
}
