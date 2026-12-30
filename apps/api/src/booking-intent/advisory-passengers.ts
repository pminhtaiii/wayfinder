import { HttpException, HttpStatus } from '@nestjs/common';
import { PassengerType } from '@prisma/client';
import { ProfileService } from '@/profile/profile.service';
import {
  BookingReadinessInlineSourceDto,
  BookingReadinessPassengerDto,
  BookingReadinessTravelerProfileSourceDto,
} from './dto/booking-readiness.dto';
import type { BookingReadinessPassengerInput } from './booking-readiness.types';

type RawRecord = Record<string, unknown>;

export type StoredOfferPassenger = {
  id: string;
  type: PassengerType;
};

function isRecord(value: unknown): value is RawRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function httpError(code: string, message: string, status: HttpStatus): HttpException {
  return new HttpException({ code, message }, status);
}

function profilePassenger(
  source: BookingReadinessTravelerProfileSourceDto,
  profile: RawRecord,
  passenger: BookingReadinessPassengerDto,
  passengerOrdinal: number,
): BookingReadinessPassengerInput {
  const identity = isRecord(profile.identity) ? profile.identity : null;
  const contact = isRecord(profile.contact) ? profile.contact : null;
  const travelDocument = isRecord(profile.travelDocument) ? profile.travelDocument : null;
  const revision =
    typeof profile.revision === 'number' && Number.isInteger(profile.revision)
      ? profile.revision
      : null;

  return {
    passengerType: passenger.passengerType,
    passengerOrdinal,
    profileRevision: revision,
    givenName: typeof identity?.givenName === 'string' ? identity.givenName : null,
    middleName: typeof identity?.middleName === 'string' ? identity.middleName : null,
    familyName: typeof identity?.familyName === 'string' ? identity.familyName : null,
    dateOfBirth: typeof identity?.dateOfBirth === 'string' ? identity.dateOfBirth : null,
    gender: typeof identity?.gender === 'string' ? identity.gender : null,
    title: typeof identity?.title === 'string' ? identity.title : null,
    email: typeof contact?.email === 'string' ? contact.email : null,
    phoneCountryCode:
      typeof contact?.phoneCountryCode === 'string' ? contact.phoneCountryCode : null,
    phoneNumber: typeof contact?.phoneNumber === 'string' ? contact.phoneNumber : null,
    documentType:
      typeof travelDocument?.documentType === 'string' ? travelDocument.documentType : null,
    passportNumber:
      typeof travelDocument?.passportNumber === 'string' ? travelDocument.passportNumber : null,
    passportExpiry:
      typeof travelDocument?.passportExpiry === 'string' ? travelDocument.passportExpiry : null,
    issuingCountry:
      typeof travelDocument?.issuingCountry === 'string' ? travelDocument.issuingCountry : null,
    nationality:
      typeof travelDocument?.nationality === 'string' ? travelDocument.nationality : null,
  };
}

function inlinePassenger(
  source: BookingReadinessInlineSourceDto,
  passenger: BookingReadinessPassengerDto,
  passengerOrdinal: number,
): BookingReadinessPassengerInput {
  return {
    passengerType: passenger.passengerType,
    passengerOrdinal,
    profileRevision: null,
    givenName: source.givenName,
    middleName: source.middleName,
    familyName: source.familyName,
    dateOfBirth: source.dateOfBirth,
    gender: source.gender,
    title: source.title,
    email: source.email,
    phoneCountryCode: source.phoneCountryCode,
    phoneNumber: source.phoneNumber,
    documentType: source.documentType,
    passportNumber: source.passportNumber,
    passportExpiry: source.passportExpiry,
    issuingCountry: source.issuingCountry,
    nationality: source.nationality,
  };
}

export async function resolveAdvisoryPassengers(
  profileService: ProfileService,
  requestedPassengers: readonly BookingReadinessPassengerDto[],
  storedPassengers: readonly StoredOfferPassenger[],
  userId: string,
): Promise<BookingReadinessPassengerInput[]> {
  let profile: RawRecord | null = null;
  const passengers: BookingReadinessPassengerInput[] = [];

  for (const passenger of requestedPassengers) {
    const passengerOrdinal =
      storedPassengers.findIndex((p) => p.id === passenger.offerPassengerId) + 1;
    const source = passenger.source;
    if (source.type === 'inline') {
      passengers.push(inlinePassenger(source, passenger, passengerOrdinal));
      continue;
    }

    if (profile === null) {
      try {
        profile = (await profileService.getProfile(userId)) as unknown as RawRecord;
      } catch (error) {
        if (error instanceof HttpException && error.getStatus() === HttpStatus.NOT_FOUND) {
          throw httpError(
            'PASSENGER_MAPPING_INVALID',
            'Passenger mapping is invalid',
            HttpStatus.UNPROCESSABLE_ENTITY,
          );
        }
        throw error;
      }
    }

    if (!isRecord(profile) || profile.profileId !== source.travelerProfileId) {
      throw httpError(
        'PASSENGER_MAPPING_INVALID',
        'Passenger mapping is invalid',
        HttpStatus.UNPROCESSABLE_ENTITY,
      );
    }

    passengers.push(profilePassenger(source, profile, passenger, passengerOrdinal));
  }

  return passengers;
}
