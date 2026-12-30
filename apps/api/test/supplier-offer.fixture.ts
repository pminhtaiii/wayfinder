export const paidOrder = {
  total_amount: '100.00',
  total_currency: 'USD',
  payment_status: { awaiting_payment: false },
};

export const domesticSlices = [
  {
    segments: [
      {
        origin: { iata_code: 'SGN' },
        destination: { iata_code: 'HAN' },
        departing_at: '2026-08-01T10:00:00Z',
        arriving_at: '2026-08-01T12:00:00Z',
      },
    ],
  },
];

export function freshOffer(
  id: string,
  passengers = [{ id: 'pas_1', type: 'adult' }],
  slices: unknown = domesticSlices,
) {
  return {
    id,
    passengers,
    slices,
    expires_at: new Date(Date.now() + 900_000).toISOString(),
    total_amount: '100.00',
    total_currency: 'USD',
  };
}
