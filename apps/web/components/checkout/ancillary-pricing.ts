export function money(amount: string | number, currency: string): string {
  const value = Number(amount);
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency,
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(Number.isFinite(value) ? value : 0);
}

export function priceKey(service: { amount: string; currency: string }): string {
  return `${service.currency}:${service.amount}`;
}
