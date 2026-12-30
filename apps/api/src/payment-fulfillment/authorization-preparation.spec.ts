import { BadRequestException, ConflictException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PrismaService } from '../prisma/prisma.service';
import {
  FulfillmentWorkflowRepository,
  type WorkflowClaim,
} from './fulfillment-workflow.repository';
import { ProviderOperationService } from './provider-operation.service';

const claim: WorkflowClaim = {
  workflowId: 'workflow',
  bookingIntentId: 'intent',
  ownerToken: 'owner',
  fence: 7n,
  leaseExpiresAt: new Date(),
};
const input = {
  paymentId: 'payment',
  logicalSequence: 1,
  requestFingerprint: 'sha256:authorization',
};
const operation = {
  id: 'authorization',
  workflowId: claim.workflowId,
  provider: 'STRIPE',
  purpose: 'AUTHORIZATION',
  paymentId: input.paymentId,
  logicalSequence: input.logicalSequence,
};

async function setup() {
  const tx = {
    fulfillmentWorkflow: {
      findUnique: jest
        .fn()
        .mockResolvedValue({ id: claim.workflowId, bookingIntentId: claim.bookingIntentId }),
    },
    payment: {
      findUnique: jest
        .fn()
        .mockResolvedValue({
          bookingIntentId: claim.bookingIntentId,
          fulfillmentWorkflowId: claim.workflowId,
        }),
    },
    providerOperation: {
      findUnique: jest.fn().mockResolvedValue(null),
      findFirst: jest.fn(),
      create: jest.fn().mockResolvedValue({ ...operation, status: 'NOT_STARTED' }),
      update: jest.fn(),
    },
    providerAttempt: {
      findMany: jest.fn().mockResolvedValue([]),
      create: jest
        .fn()
        .mockResolvedValue({
          id: 'first',
          operationId: operation.id,
          kind: 'DISPATCH',
          claimFence: claim.fence,
        }),
    },
  };
  const fence = jest.fn(
    async (owner: WorkflowClaim, write: (transaction: typeof tx) => Promise<unknown>) => {
      if (owner.fence !== claim.fence) return { kind: 'FENCED_OUT' };
      return { kind: 'APPLIED', value: await write(tx) };
    },
  );
  const module = await Test.createTestingModule({
    providers: [
      ProviderOperationService,
      { provide: PrismaService, useValue: {} },
      { provide: FulfillmentWorkflowRepository, useValue: { runFencedTransaction: fence } },
    ],
  }).compile();
  return { tx, fence, service: module.get(ProviderOperationService) };
}

it('records the browser authorization attempt and operation under a single fence', async () => {
  const { service, fence, tx } = await setup();
  await expect(service.ensureAuthorizationPrepared(claim, input)).resolves.toEqual(operation);
  expect(fence).toHaveBeenCalledTimes(1);
  expect(tx.providerOperation.create).toHaveBeenCalledWith({
    data: {
      provider: 'STRIPE',
      purpose: 'AUTHORIZATION',
      paymentId: input.paymentId,
      workflowId: claim.workflowId,
      logicalSequence: input.logicalSequence,
    },
  });
  expect(tx.providerAttempt.create).toHaveBeenCalledWith({
    data: {
      operationId: operation.id,
      kind: 'DISPATCH',
      claimFence: claim.fence,
      requestFingerprint: input.requestFingerprint,
      status: 'PREPARED',
    },
  });
  expect(tx.providerOperation.update).toHaveBeenCalledWith({
    where: { id: operation.id },
    data: { status: 'PREPARED' },
  });
});

it.each(['PREPARED', 'UNRESOLVED', 'CONFIRMED'])(
  'preserves a %s attempt on replay but refuses explicit redispatch',
  async (status) => {
    const { service, tx } = await setup();
    tx.providerOperation.findUnique.mockResolvedValue({ ...operation, status });
    tx.providerOperation.findFirst.mockResolvedValue({ ...operation, status });
    tx.providerAttempt.findMany.mockResolvedValue([
      { id: 'read', claimFence: 2n, kind: 'RECONCILIATION', operationId: operation.id },
      {
        id: 'previous',
        claimFence: 1n,
        kind: 'DISPATCH',
        operationId: operation.id,
        requestFingerprint: input.requestFingerprint,
      },
    ]);
    await expect(service.ensureAuthorizationPrepared(claim, input)).resolves.toEqual(operation);
    await expect(
      service.ensureAuthorizationPrepared(claim, { ...input, requestFingerprint: 'sha256:changed' }),
    ).rejects.toThrow('Authorization request does not match its original dispatch');
    await expect(
      service.prepareAttempt(claim, {
        operationId: operation.id,
        kind: 'DISPATCH',
        requestFingerprint: input.requestFingerprint,
      }),
    ).rejects.toThrow(ConflictException);
    expect(tx.providerOperation.create).not.toHaveBeenCalled();
    expect(tx.providerOperation.update).not.toHaveBeenCalled();
    expect(tx.providerAttempt.create).not.toHaveBeenCalled();
  },
);

it('does not treat a reconciliation read as an authorization dispatch', async () => {
  const { service, tx } = await setup();
  tx.providerOperation.findUnique.mockResolvedValue({ ...operation, status: 'UNRESOLVED' });
  tx.providerAttempt.findMany.mockResolvedValue([
    { id: 'read', claimFence: 2n, kind: 'RECONCILIATION', operationId: operation.id },
  ]);
  await expect(service.ensureAuthorizationPrepared(claim, input)).rejects.toThrow(
    ConflictException,
  );
  expect(tx.providerAttempt.create).not.toHaveBeenCalled();
  expect(tx.providerOperation.update).not.toHaveBeenCalled();
});

it('rejects expired ownership, cross-workflow payments and mismatched operation bindings', async () => {
  const { service, tx } = await setup();
  await expect(service.ensureAuthorizationPrepared({ ...claim, fence: 1n }, input)).rejects.toThrow(
    ConflictException,
  );
  expect(tx.fulfillmentWorkflow.findUnique).not.toHaveBeenCalled();
  tx.payment.findUnique.mockResolvedValueOnce({
    bookingIntentId: claim.bookingIntentId,
    fulfillmentWorkflowId: 'other',
  });
  await expect(service.ensureAuthorizationPrepared(claim, input)).rejects.toThrow(
    ConflictException,
  );
  tx.providerOperation.findUnique.mockResolvedValue({ ...operation, paymentId: 'other' });
  await expect(service.ensureAuthorizationPrepared(claim, input)).rejects.toThrow(
    ConflictException,
  );
  expect(tx.providerOperation.create).not.toHaveBeenCalled();
  expect(tx.providerAttempt.create).not.toHaveBeenCalled();
});

it('rejects malformed inputs before opening the transaction', async () => {
  const { service, fence } = await setup();
  for (const invalid of [
    { paymentId: '' },
    { logicalSequence: 0 },
    { requestFingerprint: 'bad' },
  ]) {
    await expect(
      service.ensureAuthorizationPrepared(claim, { ...input, ...invalid }),
    ).rejects.toThrow(BadRequestException);
  }
  expect(fence).not.toHaveBeenCalled();
});
