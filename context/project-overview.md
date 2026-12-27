# Flight Booking

Travelers can register, sign in, save a traveler profile, search flights, and manage bookings. Search can start from a form or chat. The assistant helps narrow options. The booking service owns the transaction.

## From search to checkout

1. The traveler supplies a route, dates and preferences. Search produces offers whose availability and price can change.
2. A chat selection must refer to a trusted offer. The web app exchanges a short-lived handoff through the server. Readiness identifies missing traveler information.
3. The traveler confirms passenger details and a booking intent. Readiness alone cannot reserve an offer or authorize payment.
4. Payment, supplier fulfillment and the traveler-facing booking status are separate outcomes. Verify each against its owning service before showing success.

Use the [glossary](../GLOSSARY.md) for domain terms, [architecture](architecture.md) for ownership and [current checkpoint](active-feature.md) for recovery limits.
