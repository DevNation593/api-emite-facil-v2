import { Body, Controller, Get, Param, Post, Put, UseGuards } from '@nestjs/common';
import { ApiException } from '../common/api-exception.js';
import { CurrentUser } from '../identity/current-user.guard.js';
import type { UserIdentity } from '../identity/request-identity.js';
import { PlanDto } from './plan.dto.js';
import { type PlanChange, PlanService, type PlanView, type PublicPlanView } from './plan.service.js';
import { PlatformAdminGuard } from './platform-admin.guard.js';

/** Los planes que se ofrecen, para la portada. Sin credenciales: lo deja pasar authentication.middleware.ts. */
@Controller('plans')
export class PlanController {
  constructor(private readonly service: PlanService) {}

  @Get()
  offered(): Promise<PublicPlanView[]> {
    return this.service.offered();
  }
}

/** Panel de administración: los planes de la plataforma. Solo platformAdmin. */
@Controller('admin/plans')
@UseGuards(PlatformAdminGuard)
export class AdminPlanController {
  constructor(private readonly service: PlanService) {}

  @Get()
  list(): Promise<PlanView[]> {
    return this.service.list();
  }

  @Post()
  create(@CurrentUser() admin: UserIdentity, @Body() request: PlanDto): Promise<PlanView> {
    return this.service.create(admin, changeOf(request));
  }

  @Put(':code')
  update(
    @CurrentUser() admin: UserIdentity,
    @Param('code') code: string,
    @Body() request: PlanDto,
  ): Promise<PlanView> {
    return this.service.update(admin, code, changeOf(request));
  }
}

function changeOf(request: PlanDto): PlanChange {
  if (request.documentsQuota === undefined) {
    throw new ApiException(400, 'VALIDATION_FAILED', 'Falta el cupo del plan', [
      { field: 'documentsQuota', message: 'must be present; null means no limit' },
    ]);
  }
  return {
    name: request.name,
    description: request.description ?? '',
    monthlyPrice: request.monthlyPrice,
    yearlyPrice: request.yearlyPrice ?? null,
    documentsQuota: request.documentsQuota,
    offered: request.offered,
    featured: request.featured,
    position: request.position,
  };
}
