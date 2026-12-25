import { Body, Controller, Get, Param, Put, Query, UseGuards } from '@nestjs/common';
import type { PageResponse } from '../common/pagination.js';
import { IntQueryPipe, StringQueryPipe } from '../common/query-params.js';
import { UuidPipe } from '../common/uuid.pipe.js';
import { CurrentUser } from '../identity/current-user.guard.js';
import type { UserIdentity } from '../identity/request-identity.js';
import { Tenant, type TenantAccess } from '../tenancy/tenant-access.js';
import { TenantAccessGuard } from '../tenancy/tenant-access.guard.js';
import { PlatformAdminGuard } from './platform-admin.guard.js';
import { UpdateSubscriptionDto } from './subscription.dto.js';
import {
  SubscriptionService,
  type SubscriptionView,
  type TenantSubscriptionView,
} from './subscription.service.js';

/** Panel de administración: la suscripción de cada empresa. Solo platformAdmin. */
@Controller('admin/subscriptions')
@UseGuards(PlatformAdminGuard)
export class AdminSubscriptionController {
  constructor(private readonly service: SubscriptionService) {}

  @Get()
  list(
    @Query('page', new IntQueryPipe(0)) page: number,
    @Query('size', new IntQueryPipe(20)) size: number,
    @Query('q', new StringQueryPipe('')) q: string,
    @Query('status', new StringQueryPipe('')) status: string,
    @Query('payment', new StringQueryPipe('')) payment: string,
  ): Promise<PageResponse<SubscriptionView>> {
    return this.service.list(q, status.trim(), payment.trim(), page, size);
  }

  @Get(':tenantId')
  get(@Param('tenantId', UuidPipe) tenantId: string): Promise<SubscriptionView> {
    return this.service.get(tenantId);
  }

  @Put(':tenantId')
  update(
    @CurrentUser() admin: UserIdentity,
    @Param('tenantId', UuidPipe) tenantId: string,
    @Body() request: UpdateSubscriptionDto,
  ): Promise<SubscriptionView> {
    return this.service.update(admin, tenantId, {
      plan: request.plan,
      status: request.status,
      validUntil: request.validUntil ?? null,
      modules: request.modules,
    });
  }
}

/** La suscripción de la empresa activa: qué submódulos puede usar y si hoy puede emitir. */
@Controller('tenants/current/subscription')
export class TenantSubscriptionController {
  constructor(private readonly service: SubscriptionService) {}

  @Get()
  @UseGuards(TenantAccessGuard)
  current(@Tenant() access: TenantAccess): Promise<TenantSubscriptionView> {
    return this.service.current(access);
  }
}
