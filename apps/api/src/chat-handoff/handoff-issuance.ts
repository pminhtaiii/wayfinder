import {
  ConflictException,
  GoneException,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '@/prisma/prisma.service';
import { type FlightSearchPort } from '@/supplier/search/flight-search.port';
import { type ChatTelemetryContext } from '@/common/observability/chat-observability';
import { CreateChatHandoffDto } from './dto/create-chat-handoff.dto';
import { ChatHandoffResponseDto } from './dto/chat-handoff-response.dto';
import { ChatHandoffTokenService } from './chat-handoff-token.service';
import { SelectionAttestationService } from '@/agent-gateway/selection-attestation.service';
import { Prisma } from '@prisma/client';
import * as crypto from 'crypto';

import { type AttestationPayload, buildOfferDisplay } from './handoff-display';
import type { HandoffOfferCache } from './handoff-offer-cache';
import type { HandoffTelemetry } from './handoff-telemetry';

export class HandoffIssuance {
  constructor(
    private readonly prisma: PrismaService,
    private readonly configService: ConfigService,
    private readonly tokenService: ChatHandoffTokenService,
    private readonly selectionAttestationService: SelectionAttestationService,
    private readonly flightSearchPort: FlightSearchPort,
    private readonly logger: Logger,
    private readonly flightOfferCache: HandoffOfferCache,
    private readonly telemetry: HandoffTelemetry,
  ) {}
  async create(
    dto: CreateChatHandoffDto,
    context: ChatTelemetryContext = {},
    expectedUserId?: string,
  ): Promise<ChatHandoffResponseDto> {
    const startedAt = Date.now();
    const isEnabled = this.configService.get<string>('FEATURE_FLAG_CHAT_HANDOFF_ISSUE') === 'true';
    if (!isEnabled) {
      throw new ServiceUnavailableException('Chat handoff issuance is disabled');
    }

    const rawAttestation = dto.selectionAttestationHash ?? dto.attestation;
    if (!rawAttestation || typeof rawAttestation !== 'string') {
      throw new UnauthorizedException('Invalid attestation format');
    }

    const parts = rawAttestation.split('_v1_');
    if (parts.length !== 2) throw new UnauthorizedException('Invalid attestation format');
    const [payloadBase64, signature] = parts[1].split('.');
    if (!payloadBase64 || !signature) throw new UnauthorizedException('Invalid attestation format');
    let payloadStr: string;
    try {
      payloadStr = Buffer.from(payloadBase64, 'base64url').toString('utf8');
    } catch (err) {
      this.logger.warn(
        `[create] Invalid attestation payload base64: ${err instanceof Error ? err.message : 'unknown'}`,
      );
      throw new UnauthorizedException('Invalid attestation payload');
    }
    let payload: AttestationPayload;
    try {
      payload = JSON.parse(payloadStr) as AttestationPayload;
    } catch (err) {
      this.logger.warn(
        `[create] Invalid attestation payload JSON: ${err instanceof Error ? err.message : 'unknown'}`,
      );
      throw new UnauthorizedException('Invalid attestation payload');
    }
    const {
      userId,
      sessionId: chatSessionId,
      version: snapshotVersion,
      expiresAt: attestationExpiresAt,
      offers,
    } = payload;
    if (!offers || !Array.isArray(offers))
      throw new UnauthorizedException('Invalid attestation offers');
    if (
      typeof dto.selectedOfferIndex !== 'number' ||
      dto.selectedOfferIndex < 1 ||
      dto.selectedOfferIndex > offers.length
    ) {
      throw new UnauthorizedException('Selected offer index out of bounds');
    }

    if (expectedUserId && expectedUserId !== userId) {
      throw new UnauthorizedException('User claim does not match attestation user');
    }

    await this.selectionAttestationService.verifySelectionAttestation(
      rawAttestation,
      userId,
      chatSessionId,
      snapshotVersion,
      offers,
    );

    if (this.prisma.chatSession) {
      const activeSession = await this.prisma.chatSession.findFirst({
        where: { id: chatSessionId, userId, deletedAt: null },
      });
      if (activeSession === null) {
        throw new NotFoundException('Active chat session not found');
      }
    }

    const selectedOffer = offers[dto.selectedOfferIndex - 1];
    const flightOfferId = selectedOffer.flightOfferId;
    const supplierOfferIdHash = this.tokenService.hashToken(selectedOffer.duffelOfferId);
    const snapshotFingerprint = this.tokenService.hashToken(JSON.stringify(offers));

    const idempotencyHash = this.tokenService.deriveIdempotencyHash(
      rawAttestation,
      dto.selectedOfferIndex,
    );

    let flightOffer = this.flightOfferCache.get(flightOfferId) ?? null;
    if (!flightOffer && this.prisma.flightOffer) {
      try {
        const lookup = await this.prisma.flightOffer.findUnique({ where: { id: flightOfferId } });
        if (lookup) {
          flightOffer = lookup;
          this.flightOfferCache.set(flightOfferId, lookup);
        }
      } catch (err) {
        this.logger.warn(
          `[create] chat_handoff_offer_lookup_failed: ${err instanceof Error ? err.message : 'unknown'}`,
        );
      }
    }

    if (!flightOffer) {
      throw new NotFoundException({
        code: 'FLIGHT_OFFER_NOT_FOUND',
        message: 'Flight offer not found or unavailable',
      });
    }

    const computedSupplierOfferIdHash = this.tokenService.hashToken(flightOffer.supplierOfferId);
    if (computedSupplierOfferIdHash !== supplierOfferIdHash) {
      throw new NotFoundException({
        code: 'FLIGHT_OFFER_NOT_FOUND',
        message: 'Flight offer not found or unavailable',
      });
    }

    const storedFacts = this.flightSearchPort.normalizeStoredOfferFacts(
      flightOffer.rawOffer,
      'primary-only',
    );
    const effectiveOfferExpiryStr =
      storedFacts.offerExpiresAt ?? selectedOffer.expires_at ?? selectedOffer.expiresAt;
    if (!effectiveOfferExpiryStr) {
      throw new GoneException({
        code: 'HANDOFF_OFFER_STALE',
        message: 'Handoff offer expiration missing',
      });
    }
    const offerExpiry = new Date(effectiveOfferExpiryStr);
    if (!Number.isFinite(offerExpiry.getTime()) || offerExpiry <= new Date()) {
      throw new GoneException({
        code: 'HANDOFF_OFFER_STALE',
        message: 'Handoff offer is stale',
      });
    }

    const attestationExpiry = new Date(attestationExpiresAt);
    if (!Number.isFinite(attestationExpiry.getTime()) || attestationExpiry <= new Date()) {
      throw new GoneException({
        code: 'HANDOFF_OFFER_STALE',
        message: 'Attestation is expired',
      });
    }

    const maxTtlTime = Date.now() + 15 * 60 * 1000;
    const effectiveExpiryTime = Math.min(
      attestationExpiry.getTime(),
      offerExpiry.getTime(),
      maxTtlTime,
    );
    const expiresAt = new Date(effectiveExpiryTime);
    if (!Number.isFinite(expiresAt.getTime()) || expiresAt <= new Date()) {
      throw new GoneException({
        code: 'HANDOFF_OFFER_STALE',
        message: 'Handoff offer is stale',
      });
    }

    const display = buildOfferDisplay(this.flightSearchPort, flightOffer, selectedOffer);

    // Active-retry convergence: check if an active valid credential already exists
    const existing = await this.prisma.chatHandoff.findUnique({
      where: { idempotencyKeyHash: idempotencyHash },
    });
    if (existing) {
      if (existing.consumedAt || existing.expiresAt <= new Date()) {
        throw new GoneException({
          code: 'HANDOFF_EXPIRED',
          message: 'Handoff expired or already consumed',
        });
      }
      const { token } = await this.tokenService.generateToken(
        existing.id,
        existing.idempotencyKeyHash,
      );
      await this.telemetry.record(
        'handoff_replay',
        'replayed',
        Date.now() - startedAt,
        context,
        userId,
        { outcome: 'idempotent_retry', retry: true },
      );
      return {
        token,
        handoffToken: token,
        expiresAt: existing.expiresAt.toISOString(),
        ...(display ? { display } : {}),
      };
    }

    try {
      const id = crypto.randomUUID();
      const { token, tokenHash, keyVersion } = await this.tokenService.generateToken(
        id,
        idempotencyHash,
      );
      const selectionAttestationHash = this.tokenService.hashToken(rawAttestation);

      const record = await this.prisma.chatHandoff.create({
        data: {
          id,
          userId,
          chatSessionId,
          flightOfferId,
          supplierOfferIdHash,
          selectionAttestationHash,
          selectedOfferIndex: dto.selectedOfferIndex,
          snapshotVersion,
          snapshotFingerprint,
          tokenHash,
          tokenKeyVersion: keyVersion,
          idempotencyKeyHash: idempotencyHash,
          expiresAt,
        },
      });

      await this.telemetry.record(
        'handoff_create',
        'created',
        Date.now() - startedAt,
        context,
        userId,
        { outcome: 'created' },
      );

      return {
        token,
        handoffToken: token,
        expiresAt: record.expiresAt.toISOString(),
        ...(display ? { display } : {}),
      };
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        const existingRecord = await this.prisma.chatHandoff.findUnique({
          where: { idempotencyKeyHash: idempotencyHash },
        });
        if (!existingRecord) {
          throw new ConflictException('Idempotency collision but record not found');
        }
        if (existingRecord.consumedAt || existingRecord.expiresAt <= new Date()) {
          throw new GoneException({
            code: 'HANDOFF_EXPIRED',
            message: 'Handoff expired or already consumed',
          });
        }

        const { token } = await this.tokenService.generateToken(
          existingRecord.id,
          existingRecord.idempotencyKeyHash,
        );

        await this.telemetry.record(
          'handoff_replay',
          'replayed',
          Date.now() - startedAt,
          context,
          userId,
          { outcome: 'idempotent_retry', retry: true },
        );

        return {
          token,
          handoffToken: token,
          expiresAt: existingRecord.expiresAt.toISOString(),
          ...(display ? { display } : {}),
        };
      }
      throw error;
    }
  }
}
