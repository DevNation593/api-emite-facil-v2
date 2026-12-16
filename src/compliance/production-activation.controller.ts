import { Body, Controller, Get, HttpCode, Param, Post, UseGuards } from '@nestjs/common';
import { UuidPipe } from '../common/uuid.pipe.js';
import { Tenant, type TenantAccess } from '../tenancy/tenant-access.js';
import { TenantAccessGuard } from '../tenancy/tenant-access.guard.js';
import { ActivationRequestDto } from './production-activation.dto.js';
import { ProductionActivation, type Readiness } from './production-activation.js';

/** Preparación y activación de producción de un emisor, como compliance/ProductionActivationController.java. */
@Controller('taxpayers/:id')
@UseGuards(TenantAccessGuard)
export class ProductionActivationController {
  constructor(private readonly activation: ProductionActivation) {}

  @Get('production-readiness')
  readiness(@Tenant() access: TenantAccess, @Param('id', UuidPipe) id: string): Promise<Readiness> {
    return this.activation.readiness(access, id);
  }

  @Post('production-activation')
  @HttpCode(200)
  activate(
    @Tenant() access: TenantAccess,
    @Param('id', UuidPipe) id: string,
    @Body() request: ActivationRequestDto,
  ): Promise<Readiness> {
    return this.activation.activate(access, id, request.sriProductionAuthorized === true);
  }
}
