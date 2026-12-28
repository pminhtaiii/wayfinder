import type { TravelerProfileResponse } from '@/lib/profile-contract';

export interface PassengerFormClientProps {
  flight: {
    id: string;
    adults: number;
    children: number;
    infants: number;
    confirmedPrice?: number;
    currency?: string;
  };
  profile: TravelerProfileResponse | null;
  offerPassengers: Array<{ id: string; type: 'ADULT' | 'CHILD' | 'INFANT' }>;
  accessToken?: string;
  offerId?: string;
  handoff?: boolean;
}

export type FormPassenger = {
  offerPassengerId: string;
  type: 'ADULT' | 'CHILD' | 'INFANT';
  givenName: string;
  familyName: string;
  dateOfBirth: string;
  gender: string;
  title: string;
  email: string;
  phoneCountryCode: string;
  phoneNumber: string;
  nationality: string;
  documentType: string;
  passportNumber: string;
  passportExpiry: string;
  issuingCountry: string;
};

export function initialPassengers(
  flight: PassengerFormClientProps['flight'],
  offerPassengers: PassengerFormClientProps['offerPassengers'],
): FormPassenger[] {
  const source =
    offerPassengers.length > 0
      ? offerPassengers
      : [
          ...Array.from({ length: flight.adults }, () => ({ id: '', type: 'ADULT' as const })),
          ...Array.from({ length: flight.children || 0 }, () => ({
            id: '',
            type: 'CHILD' as const,
          })),
          ...Array.from({ length: flight.infants || 0 }, () => ({
            id: '',
            type: 'INFANT' as const,
          })),
        ];

  return source.map((passenger) => ({
    offerPassengerId: passenger.id,
    type: passenger.type,
    givenName: '',
    familyName: '',
    dateOfBirth: '',
    gender: 'male',
    title: 'Mr',
    email: '',
    phoneCountryCode: '+1',
    phoneNumber: '',
    nationality: '',
    documentType: '',
    passportNumber: '',
    passportExpiry: '',
    issuingCountry: '',
  }));
}

export function profileValues(profile: TravelerProfileResponse): Partial<FormPassenger> {
  return {
    givenName: profile.identity?.givenName ?? '',
    familyName: profile.identity?.familyName ?? '',
    dateOfBirth: profile.identity?.dateOfBirth?.slice(0, 10) ?? '',
    gender: profile.identity?.gender ?? 'male',
    title: profile.identity?.title ?? 'Mr',
    email: profile.contact?.email ?? '',
    phoneCountryCode: profile.contact?.phoneCountryCode ?? '+1',
    phoneNumber: profile.contact?.phoneNumber ?? '',
    nationality: profile.travelDocument?.nationality ?? '',
    documentType: profile.travelDocument?.documentType ?? '',
    passportNumber: profile.travelDocument?.passportNumber ?? '',
    passportExpiry: profile.travelDocument?.passportExpiry?.slice(0, 10) ?? '',
    issuingCountry: profile.travelDocument?.issuingCountry ?? '',
  };
}
