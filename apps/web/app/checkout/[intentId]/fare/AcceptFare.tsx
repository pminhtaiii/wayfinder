'use client';

export function AcceptFare({ intentId }: { intentId: string }) {
  return (
    <button
      type="button"
      className="btn-primary px-8 py-3"
      onClick={() => window.location.replace(`/checkout/${intentId}/ancillaries`)}
    >
      Accept new fare
    </button>
  );
}
