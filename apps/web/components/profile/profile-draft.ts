import type { HourWindow, PriceSensitivity } from '@shared/types';
import type { TravelerProfileResponse, UpdateProfilePayload } from '@/lib/profile-contract';

export type ProfileDraft = {
  identity: {
    givenName: string;
    middleName: string;
    familyName: string;
    dateOfBirth: string;
    gender: string;
    title: string;
  };
  contact: {
    email: string;
    phoneCountryCode: string;
    phoneNumber: string;
  };
  travelDocument: {
    documentType: string;
    passportNumber: string;
    passportExpiry: string;
    issuingCountry: string;
    nationality: string;
  };
  preferences: {
    seatPreference: string;
    classPreference: string;
    preferredAirlines: string;
    blacklistedAirlines: string;
    preferredDepartureStart: string;
    preferredDepartureEnd: string;
    preferredArrivalStart: string;
    preferredArrivalEnd: string;
    maxStops: string;
    priceSensitivity: string;
    requiresCheckedBaggage: string;
  };
};

function valueOrEmpty(value: string | null | undefined): string {
  return value ?? '';
}

function parseWindowToDraft(window?: HourWindow | null): { start: string; end: string } {
  if (!window || typeof window.start !== 'number' || typeof window.end !== 'number') {
    return { start: '', end: '' };
  }
  return { start: String(window.start), end: String(window.end) };
}

function parseWindowDraft(startStr: string, endStr: string): HourWindow | null {
  if (!startStr.trim() || !endStr.trim()) {
    return null;
  }
  const start = Number(startStr);
  const end = Number(endStr);
  if (Number.isNaN(start) || Number.isNaN(end)) {
    return null;
  }
  return { start, end };
}

export function profileToDraft(profile: TravelerProfileResponse): ProfileDraft {
  const departureWindow = parseWindowToDraft(profile.preferences?.preferredDepartureWindow);
  const arrivalWindow = parseWindowToDraft(profile.preferences?.preferredArrivalWindow);

  return {
    identity: {
      givenName: valueOrEmpty(profile.identity?.givenName),
      middleName: valueOrEmpty(profile.identity?.middleName),
      familyName: valueOrEmpty(profile.identity?.familyName),
      dateOfBirth: valueOrEmpty(profile.identity?.dateOfBirth),
      gender: valueOrEmpty(profile.identity?.gender),
      title: valueOrEmpty(profile.identity?.title),
    },
    contact: {
      email: valueOrEmpty(profile.contact?.email),
      phoneCountryCode: valueOrEmpty(profile.contact?.phoneCountryCode),
      phoneNumber: valueOrEmpty(profile.contact?.phoneNumber),
    },
    travelDocument: {
      documentType: valueOrEmpty(profile.travelDocument?.documentType),
      passportNumber: valueOrEmpty(profile.travelDocument?.passportNumber),
      passportExpiry: valueOrEmpty(profile.travelDocument?.passportExpiry),
      issuingCountry: valueOrEmpty(profile.travelDocument?.issuingCountry),
      nationality: valueOrEmpty(profile.travelDocument?.nationality),
    },
    preferences: {
      seatPreference: valueOrEmpty(profile.preferences?.seatPreference),
      classPreference: valueOrEmpty(profile.preferences?.classPreference),
      preferredAirlines: profile.preferences?.preferredAirlines?.join(', ') ?? '',
      blacklistedAirlines: profile.preferences?.blacklistedAirlines?.join(', ') ?? '',
      preferredDepartureStart: departureWindow.start,
      preferredDepartureEnd: departureWindow.end,
      preferredArrivalStart: arrivalWindow.start,
      preferredArrivalEnd: arrivalWindow.end,
      maxStops: profile.preferences?.maxStops != null ? String(profile.preferences.maxStops) : '',
      priceSensitivity: profile.preferences?.priceSensitivity ?? '',
      requiresCheckedBaggage:
        profile.preferences?.requiresCheckedBaggage === true
          ? 'true'
          : profile.preferences?.requiresCheckedBaggage === false
            ? 'false'
            : '',
    },
  };
}

const CARRIER_CODE_REGEX = /^[A-Z0-9]{2,3}$/;

function isValidCarrierCode(code: string): boolean {
  return CARRIER_CODE_REGEX.test(code);
}

function isPriceSensitivity(value: string): value is PriceSensitivity {
  return value === 'BUDGET' || value === 'MODERATE' || value === 'FLEXIBLE';
}

function parseAirlineCodes(value: string): string[] {
  return Array.from(
    new Set(
      value
        .split(',')
        .map((code) => code.trim().toUpperCase())
        .filter(isValidCarrierCode),
    ),
  );
}

export function draftToPayload(draft: ProfileDraft, revision: number): UpdateProfilePayload {
  const documentValues = Object.values(draft.travelDocument);
  const hasTravelDocument = documentValues.some((value) => value.trim().length > 0);

  return {
    expectedRevision: revision,
    identity: {
      givenName: draft.identity.givenName.trim(),
      middleName: draft.identity.middleName.trim() || null,
      familyName: draft.identity.familyName.trim(),
      dateOfBirth: draft.identity.dateOfBirth,
      gender: draft.identity.gender,
      title: draft.identity.title,
    },
    contact: {
      email: draft.contact.email.trim(),
      phoneCountryCode: draft.contact.phoneCountryCode,
      phoneNumber: draft.contact.phoneNumber.trim(),
    },
    travelDocument: hasTravelDocument
      ? {
          documentType: draft.travelDocument.documentType,
          passportNumber: draft.travelDocument.passportNumber.trim(),
          passportExpiry: draft.travelDocument.passportExpiry,
          issuingCountry: draft.travelDocument.issuingCountry,
          nationality: draft.travelDocument.nationality,
        }
      : null,
    preferences: {
      seatPreference: draft.preferences.seatPreference || null,
      classPreference: draft.preferences.classPreference || null,
      preferredAirlines: parseAirlineCodes(draft.preferences.preferredAirlines),
      blacklistedAirlines: parseAirlineCodes(draft.preferences.blacklistedAirlines),
      preferredDepartureWindow: parseWindowDraft(
        draft.preferences.preferredDepartureStart,
        draft.preferences.preferredDepartureEnd,
      ),
      preferredArrivalWindow: parseWindowDraft(
        draft.preferences.preferredArrivalStart,
        draft.preferences.preferredArrivalEnd,
      ),
      maxStops: draft.preferences.maxStops !== '' ? Number(draft.preferences.maxStops) : null,
      priceSensitivity: isPriceSensitivity(draft.preferences.priceSensitivity)
        ? draft.preferences.priceSensitivity
        : null,
      requiresCheckedBaggage:
        draft.preferences.requiresCheckedBaggage === 'true'
          ? true
          : draft.preferences.requiresCheckedBaggage === 'false'
            ? false
            : null,
    },
  };
}

export function validateDraft(draft: ProfileDraft): Record<string, string> {
  const errors: Record<string, string> = {};
  const requiredFields: Array<[string, string]> = [
    ['identity.givenName', draft.identity.givenName],
    ['identity.familyName', draft.identity.familyName],
    ['identity.dateOfBirth', draft.identity.dateOfBirth],
    ['identity.gender', draft.identity.gender],
    ['identity.title', draft.identity.title],
    ['contact.email', draft.contact.email],
    ['contact.phoneCountryCode', draft.contact.phoneCountryCode],
    ['contact.phoneNumber', draft.contact.phoneNumber],
  ];

  requiredFields.forEach(([field, value]) => {
    if (!value.trim()) {
      errors[field] = 'This field is required.';
    }
  });

  const documentValues = Object.values(draft.travelDocument);
  if (documentValues.some((value) => value.trim().length > 0)) {
    const documentFields: Array<[string, string]> = [
      ['travelDocument.documentType', draft.travelDocument.documentType],
      ['travelDocument.passportNumber', draft.travelDocument.passportNumber],
      ['travelDocument.passportExpiry', draft.travelDocument.passportExpiry],
      ['travelDocument.issuingCountry', draft.travelDocument.issuingCountry],
      ['travelDocument.nationality', draft.travelDocument.nationality],
    ];

    documentFields.forEach(([field, value]) => {
      if (!value.trim()) {
        errors[field] = 'Complete the travel document or clear the section.';
      }
    });
  }

  if (draft.contact.email.trim() && !/^\S+@\S+\.\S+$/.test(draft.contact.email.trim())) {
    errors['contact.email'] = 'Enter a valid email address.';
  }

  const validateAirlineTokens = (value: string): boolean => {
    const tokens = value
      .split(',')
      .map((token) => token.trim())
      .filter((token) => token.length > 0);
    return tokens.every((token) => isValidCarrierCode(token.toUpperCase()));
  };

  if (!validateAirlineTokens(draft.preferences.preferredAirlines)) {
    errors['preferences.preferredAirlines'] =
      'Airline codes must be 2-3 alphanumeric characters (e.g. VN, SQ).';
  }

  if (!validateAirlineTokens(draft.preferences.blacklistedAirlines)) {
    errors['preferences.blacklistedAirlines'] =
      'Airline codes must be 2-3 alphanumeric characters (e.g. VN, SQ).';
  }

  return errors;
}
