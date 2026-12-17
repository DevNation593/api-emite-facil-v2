import { Body, Controller, Delete, Get, HttpCode, Param, Post, Put, Query, UseGuards } from '@nestjs/common';
import type { PageResponse } from '../common/pagination.js';
import { IntQueryPipe } from '../common/query-params.js';
import { UuidPipe } from '../common/uuid.pipe.js';
import { BackgroundWork } from '../orchestration/background-work.js';
import { Tenant, type TenantAccess } from '../tenancy/tenant-access.js';
import { TenantAccessGuard } from '../tenancy/tenant-access.guard.js';
import {
  type Created,
  type Delivery,
  type RotatedSecret,
  type Subscription,
  WebhookSubscriptionService,
} from './webhook-subscription.service.js';
import { CreateSubscriptionDto, UpdateSubscriptionDto } from './webhook.dto.js';

/** Suscripciones a los avisos y su historial. */
@Controller('webhooks')
@UseGuards(TenantAccessGuard)
export class WebhookController {
  constructor(
    private readonly subscriptions: WebhookSubscriptionService,
    private readonly background: BackgroundWork,
  ) {}

  @Post('subscriptions')
  @HttpCode(201)
  create(@Tenant() access: TenantAccess, @Body() request: CreateSubscriptionDto): Promise<Created> {
    return this.subscriptions.create(access, request.url, request.eventTypes, request.description);
  }

  @Get('subscriptions')
  list(@Tenant() access: TenantAccess): Promise<Subscription[]> {
    return this.subscriptions.list(access);
  }

  @Put('subscriptions/:id')
  update(
    @Tenant() access: TenantAccess,
    @Param('id', UuidPipe) id: string,
    @Body() request: UpdateSubscriptionDto,
  ): Promise<Subscription> {
    return this.subscriptions.update(access, id, request.url, request.eventTypes, request.description, request.enabled);
  }

  @Delete('subscriptions/:id')
  @HttpCode(204)
  delete(@Tenant() access: TenantAccess, @Param('id', UuidPipe) id: string): Promise<void> {
    return this.subscriptions.delete(access, id);
  }

  @Get('subscriptions/:id/deliveries')
  deliveries(
    @Tenant() access: TenantAccess,
    @Param('id', UuidPipe) id: string,
    @Query('page', new IntQueryPipe(0)) page: number,
    @Query('size', new IntQueryPipe(20)) size: number,
  ): Promise<PageResponse<Delivery>> {
    return this.subscriptions.deliveries(access, id, page, size);
  }

  @Post('deliveries/:id/retry')
  @HttpCode(202)
  retry(@Tenant() access: TenantAccess, @Param('id', UuidPipe) id: string): Promise<void> {
    return this.subscriptions.retry(access, id);
  }

  /** Envía un aviso de prueba a la dirección, sin comprobante: para probarla sin emitir nada. */
  @Post('subscriptions/:id/test')
  @HttpCode(202)
  async test(@Tenant() access: TenantAccess, @Param('id', UuidPipe) id: string): Promise<Delivery> {
    const delivery = await this.subscriptions.requestTest(access, id);
    // El aviso de prueba no tiene comprobante: su agregado es la suscripción.
    this.background.after(access.tenantId, id);
    return delivery;
  }

  /** Cambia el secreto de firma y lo devuelve: es la única vez que se muestra. */
  @Post('subscriptions/:id/secret')
  @HttpCode(200)
  rotate(@Tenant() access: TenantAccess, @Param('id', UuidPipe) id: string): Promise<RotatedSecret> {
    return this.subscriptions.rotate(access, id);
  }
}
