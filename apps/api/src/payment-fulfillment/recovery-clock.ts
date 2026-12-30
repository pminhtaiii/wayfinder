// Business time for reconciliation only. Lease fencing uses PostgreSQL time.
export const recoveryClock = { now: () => new Date() };
