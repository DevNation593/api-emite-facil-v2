import { Body, Controller, Get, Headers, HttpCode, Param, Post, Query, UseGuards } from '@nestjs/common';
import { requireIdempotencyKey } from '../billing/idempotency-key.js';
import type { PageResponse } from '../common/pagination.js';
import { IntQueryPipe } from '../common/query-params.js';
import { UuidPipe } from '../common/uuid.pipe.js';
import { CurrentUser } from '../identity/current-user.guard.js';
import type { UserIdentity } from '../identity/request-identity.js';
import { RegisterPaymentDto, VoidPaymentDto } from './payment.dto.js';
import { PaymentService, type PaymentView, type VoidedPaymentView } from './payment.service.js';
import { PlatformAdminGuard } from './platform-admin.guard.js';

/** Panel de administración: los pagos de la cuenta que paga cada empresa. Solo platformAdmin. */
@Controller('admin/subscriptions/:tenantId/payments')
@UseGuards(PlatformAdminGuard)
export class AdminPaymentController {
  constructor(private readonly service: PaymentService) {}

  @Get()
  list(
    @Param('tenantId', UuidPipe) tenantId: string,
    @Query('page', new IntQueryPipe(0)) page: number,
    @Query('size', new IntQueryPipe(20)) size: number,
  ): Promise<PageResponse<PaymentView>> {
    return this.service.list(tenantId, page, size);
  }

  @Post()
  register(
    @CurrentUser() admin: UserIdentity,
    @Param('tenantId', UuidPipe) tenantId: string,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body() request: RegisterPaymentDto,
  ): Promise<PaymentView> {
    requireIdempotencyKey(idempotencyKey, 'El registro de un pago');
    return this.service.register(admin, tenantId, idempotencyKey, {
      plan: request.plan,
      period: request.period,
      amount: request.amount,
      paidOn: request.paidOn,
      method: request.method,
      reference: request.reference ?? null,
      note: request.note ?? null,
    });
  }

  @Post(':paymentId/void')
  @HttpCode(200)
  void(
    @CurrentUser() admin: UserIdentity,
    @Param('tenantId', UuidPipe) tenantId: string,
    @Param('paymentId', UuidPipe) paymentId: string,
    @Body() request: VoidPaymentDto,
  ): Promise<VoidedPaymentView> {
    return this.service.void(admin, tenantId, paymentId, request.reason);
  }
}
