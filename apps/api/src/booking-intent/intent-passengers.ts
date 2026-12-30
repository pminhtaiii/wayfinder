import { ConflictException, HttpException, HttpStatus } from '@nestjs/common';
import { FlightOffer, Prisma, PassengerType } from '@prisma/client';
import { PrismaService } from '@/prisma/prisma.service';
import { CreateIntentDto } from './dto/create-intent.dto';
import { BookingReadinessService } from './booking-readiness.service';
import {
  PassengerSourceResolverService,
  type PassengerSourceRequest,
  type ResolvedPassenger,
} from './passenger-source-resolver.service';
import { PassengerSnapshotService } from './passenger-snapshot.service';

type LegacyIntentPassenger = {
  type: PassengerType;
  givenName: string;
  familyName: string;
  dateOfBirth: string;
  gender: string;
  nationality?: string;
  passportNumber?: string;
  passportExpiry?: string;
  useProfile?: boolean;
};

type ResolvedIntentPassenger = LegacyIntentPassenger & {
  travelerProfileId?: string;
  profileRevision?: number;
};

export class IntentPassengers {
  constructor(
    private readonly prisma: PrismaService,
    private readonly decryptProfileField: (value: string | null) => string | null,
    private readonly passengerSourceResolver?: PassengerSourceResolverService,
    private readonly passengerSnapshotService?: PassengerSnapshotService,
    private readonly bookingReadinessService?: BookingReadinessService,
  ) {}
  async resolve(
    userId: string,
    dto: CreateIntentDto,
    flightOffer: FlightOffer,
    allowLegacy: boolean,
  ) {
    const canonicalPassengerCount = dto.passengers.filter(
      (passenger) => passenger.source != null,
    ).length;
    if (canonicalPassengerCount > 0 && canonicalPassengerCount < dto.passengers.length) {
      throw new HttpException(
        {
          code: 'PASSENGER_SOURCE_INVALID',
          message: 'Passenger source is invalid',
        },
        HttpStatus.BAD_REQUEST,
      );
    }
    const hasCanonicalSources = canonicalPassengerCount === dto.passengers.length;

    if (!hasCanonicalSources && !allowLegacy) {
      throw new HttpException(
        {
          code: 'PASSENGER_SOURCE_INVALID',
          message: 'Canonical passenger sources are required',
        },
        HttpStatus.BAD_REQUEST,
      );
    }

    if (
      dto.passengers.some((passenger) => passenger.useProfile !== undefined) &&
      hasCanonicalSources
    ) {
      throw new HttpException(
        {
          code: 'PASSENGER_SOURCE_CONFLICT',
          message: 'Passenger source conflicts with legacy profile selection',
        },
        HttpStatus.BAD_REQUEST,
      );
    }

    let canonicalPassengers: ResolvedPassenger[] | null = null;
    let legacyPassengers: ResolvedIntentPassenger[] | null = null;
    if (hasCanonicalSources) {
      if (
        !this.passengerSourceResolver ||
        !this.passengerSnapshotService ||
        !this.bookingReadinessService
      ) {
        throw new HttpException(
          {
            code: 'READINESS_DEPENDENCY_UNAVAILABLE',
            message: 'Booking readiness dependencies are unavailable',
          },
          HttpStatus.SERVICE_UNAVAILABLE,
        );
      }

      canonicalPassengers = await this.passengerSourceResolver.resolve(
        userId,
        dto.passengers.map((passenger) => ({
          offerPassengerId: passenger.offerPassengerId,
          type: passenger.type,
          source: passenger.source,
        })) as PassengerSourceRequest[],
      );
    } else {
      const legacyInputPassengers = dto.passengers as unknown as LegacyIntentPassenger[];
      if (
        legacyInputPassengers.some(
          (passenger, index) =>
            passenger.useProfile === true &&
            (index !== 0 || passenger.type !== PassengerType.ADULT),
        )
      ) {
        throw new HttpException(
          {
            code: 'LEGACY_PROFILE_SOURCE_UNSUPPORTED',
            message: 'Legacy profile selection is supported only for the primary adult',
          },
          HttpStatus.BAD_REQUEST,
        );
      }
      legacyPassengers = await this.applyPrimaryPassengerPrefill(userId, legacyInputPassengers);
    }

    const passengersForValidation = canonicalPassengers ?? legacyPassengers ?? [];
    this.validatePassengerCountAgainstOffer(passengersForValidation, {
      adults: flightOffer.adults,
      children: flightOffer.children,
      infants: flightOffer.infants,
    });

    return { canonicalPassengers, legacyPassengers, passengersForValidation };
  }
  private async applyPrimaryPassengerPrefill(
    userId: string,
    passengers: LegacyIntentPassenger[],
  ): Promise<ResolvedIntentPassenger[]> {
    const merged: ResolvedIntentPassenger[] = passengers.map((passenger) => ({ ...passenger }));

    if (
      merged.length === 0 ||
      merged[0].type !== PassengerType.ADULT ||
      merged[0].useProfile !== true
    ) {
      return merged;
    }

    const profile = await this.prisma.travelerProfile.findUnique({
      where: { userId },
      select: {
        id: true,
        nationality: true,
        passportNumber: true,
        passportExpiry: true,
      },
    });

    if (!profile) {
      return merged;
    }

    const primary = merged[0];
    const resolvedPassport = this.decryptProfileField(profile.passportNumber);
    const resolvedPassportExpiry = profile.passportExpiry
      ? profile.passportExpiry.toISOString().slice(0, 10)
      : null;

    merged[0] = {
      ...primary,
      nationality: (primary.nationality || profile.nationality || undefined)?.toUpperCase(),
      passportNumber: primary.passportNumber || resolvedPassport || undefined,
      passportExpiry: primary.passportExpiry || resolvedPassportExpiry || undefined,
      travelerProfileId: profile.id,
    };

    return merged;
  }

  private validatePassengerCountAgainstOffer(
    passengers: readonly { type: PassengerType }[],
    offerBreakdown: { adults: number; children: number; infants: number },
  ): void {
    const counts = passengers.reduce(
      (acc, passenger) => {
        if (passenger.type === PassengerType.ADULT) acc.adults += 1;
        if (passenger.type === PassengerType.CHILD) acc.children += 1;
        if (passenger.type === PassengerType.INFANT) acc.infants += 1;
        return acc;
      },
      { adults: 0, children: 0, infants: 0 },
    );

    if (
      counts.adults !== offerBreakdown.adults ||
      counts.children !== offerBreakdown.children ||
      counts.infants !== offerBreakdown.infants
    ) {
      throw new HttpException(
        {
          code: 'PASSENGER_COUNT_MISMATCH',
          message: 'Passenger details count must match the declared passenger breakdown',
        },
        HttpStatus.BAD_REQUEST,
      );
    }
  }
}
export async function assertCanonicalProfileRevisions(
  tx: Prisma.TransactionClient,
  userId: string,
  passengers: readonly ResolvedPassenger[],
): Promise<void> {
  const checkedProfiles = new Set<string>();

  for (const passenger of passengers) {
    if (
      !passenger.travelerProfileId ||
      passenger.profileRevision === null ||
      passenger.profileRevision === undefined ||
      checkedProfiles.has(passenger.travelerProfileId)
    ) {
      continue;
    }

    checkedProfiles.add(passenger.travelerProfileId);
    const currentProfile = await tx.travelerProfile.findFirst({
      where: { id: passenger.travelerProfileId, userId },
      select: { revision: true },
    });

    if (!currentProfile || currentProfile.revision !== passenger.profileRevision) {
      throw new ConflictException({
        code: 'PROFILE_CHANGED',
        message: 'Traveler profile changed',
      });
    }
  }
}
