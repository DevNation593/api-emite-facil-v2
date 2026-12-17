import { Controller, HttpCode, Inject, Post, Req } from '@nestjs/common';
import type { Request } from 'express';
import { APP_CONFIG, type AppConfig } from '../config/app-config.js';
import { clientAddress } from '../identity/client-address.js';
import { TickGuard } from './tick-guard.js';
import { TickService, type TickSummary } from './tick.service.js';

/**
 * Ruta interna que Supabase (pg_cron) llama cada minuto. No lleva identidad de usuario: la autentica el secreto
 * del tick (TickGuard). Un fallo del tick sale por el filtro de errores, sin detalles internos.
 */
@Controller('internal')
export class TickController {
  constructor(
    private readonly guard: TickGuard,
    private readonly service: TickService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  @Post('tick')
  @HttpCode(200)
  async tick(@Req() http: Request): Promise<TickSummary> {
    const ip = clientAddress(
      http.headers['x-forwarded-for'],
      http.socket.remoteAddress,
      this.config.auth.trustedProxyHops,
    );
    await this.guard.authorize(http.headers.authorization, ip);
    return this.service.tick(this.config.tick.budgetMs);
  }
}
