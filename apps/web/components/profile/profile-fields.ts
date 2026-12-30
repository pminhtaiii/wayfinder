export type ProfileSection = 'identity' | 'contact' | 'travelDocument' | 'preferences';
export type SelectOption = { value: string; label: string };

export const sectionLabels: Record<ProfileSection, string> = {
  identity: 'Identity',
  contact: 'Contact details',
  travelDocument: 'Travel document',
  preferences: 'Travel preferences',
};

export const sectionDescriptions: Record<ProfileSection, string> = {
  identity: 'Use your name exactly as it appears on your travel document.',
  contact: 'We only use these details for booking updates and support.',
  travelDocument: 'Stored securely and only used when a booking requires it.',
  preferences: 'Optional defaults that make future searches faster.',
};

export const titleOptions: SelectOption[] = [
  { value: '', label: 'Select a title' },
  { value: 'mr', label: 'Mr' },
  { value: 'ms', label: 'Ms' },
  { value: 'mrs', label: 'Mrs' },
  { value: 'mx', label: 'Mx' },
];

export const genderOptions: SelectOption[] = [
  { value: '', label: 'Select a gender' },
  { value: 'female', label: 'Female' },
  { value: 'male', label: 'Male' },
  { value: 'non-binary', label: 'Non-binary' },
  { value: 'prefer-not-to-say', label: 'Prefer not to say' },
];

export const documentOptions: SelectOption[] = [
  { value: '', label: 'Select a document' },
  { value: 'passport', label: 'Passport' },
  { value: 'national-id', label: 'National ID' },
];

export const seatOptions: SelectOption[] = [
  { value: '', label: 'No preference' },
  { value: 'window', label: 'Window' },
  { value: 'aisle', label: 'Aisle' },
];

export const classOptions: SelectOption[] = [
  { value: '', label: 'No preference' },
  { value: 'economy', label: 'Economy' },
  { value: 'premium-economy', label: 'Premium economy' },
  { value: 'business', label: 'Business' },
];

export function getMaskedPassport(passportNumber: string): string {
  if (!passportNumber) {
    return 'Not added';
  }

  return `•••• ${passportNumber.slice(-4)}`;
}

export const countryOptions: SelectOption[] = [
  { value: '', label: 'Select a country' },
  { value: 'VN', label: 'Vietnam' },
  { value: 'SG', label: 'Singapore' },
  { value: 'JP', label: 'Japan' },
  { value: 'US', label: 'United States' },
  { value: 'GB', label: 'United Kingdom' },
];

export const phoneCountryOptions: SelectOption[] = [
  { value: '+84', label: 'VN +84' },
  { value: '+65', label: 'SG +65' },
  { value: '+81', label: 'JP +81' },
  { value: '+1', label: 'US +1' },
  { value: '+44', label: 'GB +44' },
];

export const maxStopsOptions: SelectOption[] = [
  { value: '', label: 'Any' },
  { value: '0', label: 'Direct only' },
  { value: '1', label: 'Max 1 stop' },
  { value: '2', label: 'Max 2 stops' },
];

export const priceSensitivityOptions: SelectOption[] = [
  { value: '', label: 'No preference' },
  { value: 'BUDGET', label: 'Budget-conscious' },
  { value: 'MODERATE', label: 'Moderate' },
  { value: 'FLEXIBLE', label: 'Flexible' },
];

export const baggageOptions: SelectOption[] = [
  { value: '', label: 'No preference' },
  { value: 'true', label: 'Checked bag required' },
  { value: 'false', label: 'Carry-on only / Not required' },
];

export const hourOptions: SelectOption[] = [
  { value: '', label: 'No time preference' },
  ...Array.from({ length: 24 }, (_, i) => ({
    value: String(i),
    label: `${String(i).padStart(2, '0')}:00`,
  })),
];
