import { FlightOffer } from '@prisma/client';

export class HandoffOfferCache {
  private readonly offers = new Map<string, FlightOffer>();
  get(id: string) {
    return this.offers.get(id);
  }
  set(id: string, offer: FlightOffer): void {
    if (this.offers.size >= 500) {
      const firstKey = this.offers.keys().next().value;
      if (firstKey) this.offers.delete(firstKey);
    }
    this.offers.set(id, offer);
  }
}
