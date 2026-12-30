import 'reflect-metadata';
import { Test } from '@nestjs/testing';
import { ForbiddenException } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { JwtAuthGuard } from '@/auth/guards/jwt-auth.guard';
import { RolesGuard } from '@/auth/guards/roles.guard';
import { FulfillmentReconciliationService } from '@/payment-fulfillment/fulfillment-reconciliation.service';
import { AdminReconciliationController } from './admin-reconciliation.controller';

it('requires an authenticated operator and exposes no financial override', async () => {
  const inspect = jest.fn();
  const module = await Test.createTestingModule({
    controllers: [AdminReconciliationController],
    providers: [{ provide: FulfillmentReconciliationService, useValue: { inspect } }],
  })
    .overrideGuard(JwtAuthGuard)
    .useValue({})
    .overrideGuard(RolesGuard)
    .useValue({})
    .compile();
  const controller = module.get(AdminReconciliationController);
  expect(Reflect.getMetadata(GUARDS_METADATA, AdminReconciliationController)).toEqual([
    JwtAuthGuard,
    RolesGuard,
  ]);
  expect(Reflect.getMetadata('roles', AdminReconciliationController)).toEqual(['ADMIN']);
  expect(() => controller.reconcile('flow', {})).toThrow(ForbiddenException);
  expect(inspect).not.toHaveBeenCalled();
  controller.reconcile('flow', { user: { id: 'operator' } });
  expect(inspect).toHaveBeenCalledWith('flow', 'operator');
  expect(Object.getOwnPropertyNames(AdminReconciliationController.prototype).sort()).toEqual([
    'constructor',
    'detail',
    'list',
    'reconcile',
  ]);
  await module.close();
});
