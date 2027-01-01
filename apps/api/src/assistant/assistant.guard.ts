import { timingSafeEqual } from 'node:crypto';
import {
  type CanActivate,
  type ExecutionContext,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { Request } from 'express';

/**
 * Guards every endpoint used by the Meo Meo voice assistant.
 * - Off (404) until ASSISTANT_API_SECRET is set.
 * - The caller must send the secret in `x-assistant-secret`.
 * - Calls that came through Cloudflare (cf-connecting-ip) or any proxy (x-forwarded-for) are refused even
 *   with the secret, so these routes only work from the iMac itself, never from the internet.
 */
@Injectable()
export class AssistantGuard implements CanActivate {
  canActivate(ctx: ExecutionContext): boolean {
    const secret = process.env.ASSISTANT_API_SECRET;
    if (!secret) throw new NotFoundException();
    const req = ctx.switchToHttp().getRequest<Request>();
    if (req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || req.headers['forwarded'])
      throw new ForbiddenException();
    const given = req.headers['x-assistant-secret'];
    const a = Buffer.from(typeof given === 'string' ? given : '');
    const b = Buffer.from(secret);
    if (a.length !== b.length || !timingSafeEqual(a, b)) throw new ForbiddenException();
    return true;
  }
}

/** Extra switch for endpoints that change stock: refused until ASSISTANT_WRITE=on. Use after AssistantGuard. */
@Injectable()
export class AssistantWriteGuard implements CanActivate {
  canActivate(): boolean {
    if (process.env.ASSISTANT_WRITE !== 'on')
      throw new ForbiddenException('Trợ lý chưa được phép thay đổi kho (đặt ASSISTANT_WRITE=on trong .env)');
    return true;
  }
}
