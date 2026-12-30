import { ForbiddenException, GoneException, NotFoundException } from '@nestjs/common';
import { PassengerType } from '@prisma/client';
import { PrismaService } from '@/prisma/prisma.service';
import { EncryptionService } from '@/common/encryption.service';
import type { MaskedPassengerSummary } from './passenger-snapshot.service';
import {
  BookingIntentPrefillResponseDto,
  GetBookingIntentResponseDto,
} from './dto/intent-response.dto';

export class IntentReadModel {
  constructor(
    private readonly prisma: PrismaService,
    private readonly encryptionService: EncryptionService,
  ) {}
  async getIntent(userId: string, intentId: string): Promise<GetBookingIntentResponseDto> {
    const intent = await this.prisma.bookingIntent.findUnique({
      where: { id: intentId },
      include: {
        passengers: {
          orderBy: {
            position: 'asc',
          },
        },
      },
    });

    if (!intent) {
      throw new NotFoundException({
        code: 'NOT_FOUND',
        message: 'Booking intent not found',
      });
    }

    if (intent.userId !== userId) {
      throw new ForbiddenException({
        code: 'FORBIDDEN',
        message: 'You do not have access to this booking intent',
      });
    }

    if (intent.status === 'EXPIRED') {
      throw new GoneException({
        code: 'INTENT_EXPIRED',
        message: 'This booking intent has expired',
      });
    }

    return {
      intentId: intent.id,
      status: intent.status,
      originalPrice: Number(intent.originalPrice),
      confirmedPrice: Number(intent.confirmedPrice),
      priceChanged: intent.priceChanged,
      currency: intent.currency,
      pricedAt: intent.pricedAt.toISOString(),
      intentExpiresAt: intent.intentExpiresAt.toISOString(),
      offerExpiresAt: intent.offerExpiresAt ? intent.offerExpiresAt.toISOString() : null,
      createdAt: intent.createdAt.toISOString(),
      passengers: intent.passengers.map((passenger, index) => ({
        ...this.toSafePassengerSummary(
          {
            ...passenger,
            intentId: passenger.intentId ?? intent.id,
          },
          index,
        ),
        type: passenger.type,
        givenName: passenger.givenName,
        familyName: passenger.familyName,
        gender: passenger.gender,
        nationality: passenger.nationality,
        passportNumber: null,
        passportExpiry: null,
      })),
      flight: {
        origin: intent.origin,
        destination: intent.destination,
        departureDate: this.toDateOnly(intent.departureDate),
        returnDate: intent.returnDate ? this.toDateOnly(intent.returnDate) : null,
        cabinClass: intent.cabinClass,
        adults: intent.adults,
        children: intent.children,
        infants: intent.infants,
      },
    };
  }

  async getPrefill(userId: string): Promise<BookingIntentPrefillResponseDto> {
    const profile = await this.prisma.travelerProfile.findUnique({
      where: { userId },
      select: {
        seatPreference: true,
        classPreference: true,
        nationality: true,
        passportNumber: true,
        passportExpiry: true,
      },
    });

    if (!profile) {
      return {
        hasProfile: false,
        passenger: null,
        missingFields: [],
      };
    }

    const passportNumber = this.decryptProfileField(profile.passportNumber);
    const passportExpiry = profile.passportExpiry ? this.toDateOnly(profile.passportExpiry) : null;

    const passenger = {
      givenName: null,
      familyName: null,
      dateOfBirth: null,
      gender: null,
      nationality: profile.nationality || null,
      passportNumber,
      passportExpiry,
      seatPreference: profile.seatPreference || null,
      classPreference: profile.classPreference || null,
    };

    const missingFields = Object.entries(passenger)
      .filter((entry) => {
        const [key, value] = entry;
        if (key === 'seatPreference' || key === 'classPreference') {
          return false;
        }
        return value === null;
      })
      .map(([key]) => key);

    return {
      hasProfile: true,
      passenger,
      missingFields,
    };
  }

  toSafePassengerSummary(
    passenger: {
      id: string;
      position?: number;
      snapshotVersion?: number;
      intentId?: string;
      type: PassengerType;
      givenName: string;
      familyName: string;
      documentType?: string | null;
      issuingCountry?: string | null;
      passportNumber?: string | null;
      passportExpiry?: string | null;
      email?: string | null;
      phoneCountryCode?: string | null;
      phoneNumber?: string | null;
      travelerProfileId?: string | null;
    },
    fallbackPosition = 0,
  ): MaskedPassengerSummary & { id: string } {
    const passengerOrdinal = Number.isFinite(passenger.position)
      ? (passenger.position as number) + 1
      : fallbackPosition + 1;

    const hasPassport = Boolean(passenger.passportNumber || passenger.passportExpiry);
    const maskedPassportSummary = this.maskPassportSummary(passenger, fallbackPosition);
    const emailMasked = this.maskEmail(passenger.email ?? null);
    const phoneMasked = this.maskPhone(
      passenger.phoneCountryCode ?? null,
      passenger.phoneNumber ?? null,
    );
    const maskedContactSummary =
      [emailMasked, phoneMasked].filter(Boolean).join(' ').trim() || null;

    return {
      id: passenger.id,
      passengerType: passenger.type,
      passengerOrdinal,
      nameSummary: `${this.maskName(passenger.givenName)} ${this.maskName(passenger.familyName)}`,
      documentSummary: {
        documentType: passenger.documentType ?? null,
        issuingCountry: passenger.issuingCountry ?? null,
        hasPassport,
        maskedPassportSummary,
      },
      contactSummary: {
        email: emailMasked,
        phone: phoneMasked,
        maskedContactSummary,
      },
      preFilledFromProfile:
        passenger.travelerProfileId !== null && passenger.travelerProfileId !== undefined,
      maskedPassportSummary,
      maskedContactSummary,
    };
  }

  private maskPassportSummary(
    passenger: {
      passportNumber?: string | null;
      passportExpiry?: string | null;
      intentId?: string | null;
      position?: number | null;
      snapshotVersion?: number | null;
    },
    fallbackPosition = 0,
  ): string | null {
    if (!passenger.passportNumber && !passenger.passportExpiry) {
      return null;
    }
    if (passenger.passportNumber) {
      try {
        const position =
          typeof passenger.position === 'number' ? passenger.position : fallbackPosition;
        const snapshotVersion =
          typeof passenger.snapshotVersion === 'number' ? passenger.snapshotVersion : 1;
        const intentId = passenger.intentId;
        if (intentId) {
          const decrypted = this.encryptionService.decryptBound(passenger.passportNumber, {
            snapshotVersion,
            intentId,
            position,
            fieldName: 'passportNumber',
          });
          return '•••• ' + decrypted.slice(-4);
        }
        const decrypted = this.encryptionService.decrypt(passenger.passportNumber);
        return '•••• ' + decrypted.slice(-4);
      } catch {
        if (!passenger.passportNumber.includes(':')) {
          return '•••• ' + passenger.passportNumber.slice(-4);
        }
        return '•••• ••••';
      }
    }
    return '•••• ••••';
  }

  private maskName(value: string): string {
    return value.length > 0 ? `${value[0]}•••` : '•••';
  }

  private maskEmail(value: string | null): string | null {
    if (!value) return null;
    const at = value.indexOf('@');
    return at > 0 ? `${value[0]}•••${value.slice(at)}` : '•••';
  }

  private maskPhone(countryCode: string | null, value: string | null): string | null {
    if (!value) return null;
    return `${countryCode ?? ''}••••${value.slice(-2)}`;
  }

  decryptProfileField(value: string | null): string | null {
    if (!value) {
      return null;
    }

    // TravelerProfile rows can contain either plaintext legacy values or encrypted payloads.
    const marker = 'v1:';
    if (!value.startsWith(marker)) {
      return value;
    }

    try {
      const encryptedValue = value.substring(marker.length);
      return this.encryptionService.decrypt(encryptedValue);
    } catch {
      return null;
    }
  }

  private toDateOnly(input: Date): string {
    return input.toISOString().slice(0, 10);
  }
}
