import { randomUUID } from 'node:crypto';
import { Test } from '@nestjs/testing';
import { PrismaClient } from '@prisma/client';
import { PrismaService } from '@/prisma/prisma.service';
import { FulfillmentWorkflowRepository } from '@/payment-fulfillment/fulfillment-workflow.repository';
import { ProviderOperationService } from '@/payment-fulfillment/provider-operation.service';
import { startFulfillmentHarnessDriver } from './bootstrap';

export async function withJournal(
  check: (fixture: {
    client: PrismaClient;
    claims: FulfillmentWorkflowRepository;
    operations: ProviderOperationService;
    intentId: string;
    newKey: () => Promise<string>;
  }) => Promise<void>,
) {
  const databaseUrl = process.env.FULFILLMENT_DATABASE_URL;
  if (!databaseUrl || !process.env.FULFILLMENT_ACCEPTANCE_RUN) {
    throw Error('Run through controlled fulfillment acceptance');
  }
  const owner = await startFulfillmentHarnessDriver({ databaseUrl });
  try {
    const run = await owner.driver.allocate({
      scenario: 'payment-journal',
      seed: randomUUID(),
      startTime: new Date().toISOString(),
    });
    const db = owner.applicationOptions(run.runId).databaseUrl;
    const client = new PrismaClient({ datasources: { db: { url: db } } });
    try {
      const module = await Test.createTestingModule({
        providers: [
          FulfillmentWorkflowRepository,
          ProviderOperationService,
          { provide: PrismaService, useValue: client },
        ],
      }).compile();
      try {
        const intent = await client.bookingIntent.create({
          data: {
            userId: run.customer.id,
            supplierOfferId: randomUUID(),
            originalPrice: 420,
            confirmedPrice: 420,
            pricedAt: new Date(),
            origin: 'SFO',
            destination: 'LAX',
            adults: 1,
            departureDate: new Date(Date.now() + 86400000 * 30),
            rawOfferSnapshot: { fixture: 'controlled' },
            intentExpiresAt: new Date(Date.now() + 1800000),
          },
        });
        await check({
          client,
          intentId: intent.id,
          claims: module.get(FulfillmentWorkflowRepository),
          operations: module.get(ProviderOperationService),
          async newKey() {
            return (
              await client.idempotencyKey.create({
                data: {
                  key: randomUUID(),
                  requestHash: 'a'.repeat(64),
                  customerId: run.customer.id,
                  requestPath: '/api/bookings/payment/create',
                  expiresAt: new Date(Date.now() + 3600000),
                },
              })
            ).id;
          },
        });
      } finally {
        await module.close();
      }
    } finally {
      try {
        await client.$disconnect();
      } finally {
        const teardown = await owner.driver.teardown(run.runId);
        expect(teardown.leakedResourceCount).toBe(0);
        expect(teardown.droppedSchema).toBe(new URL(db).searchParams.get('schema'));
      }
    }
  } finally {
    await owner.close();
  }
}
