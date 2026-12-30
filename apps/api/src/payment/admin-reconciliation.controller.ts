import { Controller, ForbiddenException, Get, Param, Post, Req, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '@/auth/guards/jwt-auth.guard';
import { Roles } from '@/auth/decorators/roles.decorator';
import { RolesGuard } from '@/auth/guards/roles.guard';
import { FulfillmentReconciliationService } from '@/payment-fulfillment/fulfillment-reconciliation.service';

@Controller('admin/booking-reconciliation')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('ADMIN')
export class AdminReconciliationController {
  constructor(private readonly reconciliation: FulfillmentReconciliationService) {}

  @Get()
  list() {
    return this.reconciliation.list();
  }

  @Get(':id')
  detail(@Param('id') id: string) {
    return this.reconciliation.detail(id);
  }

  @Post(':id/reconcile')
  reconcile(@Param('id') id: string, @Req() request: { user?: { id?: string } }) {
    const actor = request.user?.id;
    if (!actor) throw new ForbiddenException();
    return this.reconciliation.inspect(id, actor);
  }
}
