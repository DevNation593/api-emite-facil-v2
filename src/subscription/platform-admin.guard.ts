import { type CanActivate, type ExecutionContext, Inject, Injectable } from '@nestjs/common';
import type { Request } from 'express';
import type { Kysely } from 'kysely';
import { ApiException } from '../common/api-exception.js';
import { DATABASE } from '../database/database.module.js';
import type { DB } from '../database/schema.js';
import { CurrentUserGuard } from '../identity/current-user.guard.js';
import { cachedUser, unauthenticated } from '../identity/request-identity.js';

/**
 * El panel de administración de la plataforma: solo una persona (no una API key) cuya cuenta tiene
 * platform_admin. A cualquier otra responde 403 FORBIDDEN, sin decir si el recurso existe.
 */
@Injectable()
export class PlatformAdminGuard implements CanActivate {
  private readonly person: CurrentUserGuard;

  constructor(@Inject(DATABASE) db: Kysely<DB>) {
    this.person = new CurrentUserGuard(db);
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    await this.person.canActivate(context);
    const user = cachedUser(context.switchToHttp().getRequest<Request>());
    if (user === undefined) throw unauthenticated();
    if (!user.platformAdmin) {
      throw new ApiException(403, 'FORBIDDEN', 'Solo la administración de la plataforma puede hacer esto');
    }
    return true;
  }
}
