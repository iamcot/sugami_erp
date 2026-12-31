import { ForbiddenException, NotFoundException, type ExecutionContext } from '@nestjs/common';
import { afterEach, describe, expect, it } from 'vitest';
import { periodRange, summarizePack } from './assistant-summary.js';
import { AssistantGuard } from './assistant.guard.js';

const ctx = (headers: Record<string, string>) =>
  ({ switchToHttp: () => ({ getRequest: () => ({ headers }) }) }) as unknown as ExecutionContext;

describe('AssistantGuard', () => {
  afterEach(() => delete process.env.ASSISTANT_API_SECRET);
  const guard = new AssistantGuard();

  it('is off without a secret', () => {
    expect(() => guard.canActivate(ctx({ 'x-assistant-secret': 'x' }))).toThrow(NotFoundException);
  });
  it('needs the right secret', () => {
    process.env.ASSISTANT_API_SECRET = 'abc';
    expect(() => guard.canActivate(ctx({}))).toThrow(ForbiddenException);
    expect(() => guard.canActivate(ctx({ 'x-assistant-secret': 'abd' }))).toThrow(ForbiddenException);
    expect(guard.canActivate(ctx({ 'x-assistant-secret': 'abc' }))).toBe(true);
  });
  it('refuses calls that came through Cloudflare or a proxy, even with the secret', () => {
    process.env.ASSISTANT_API_SECRET = 'abc';
    for (const h of ['cf-connecting-ip', 'x-forwarded-for'])
      expect(() => guard.canActivate(ctx({ 'x-assistant-secret': 'abc', [h]: '1.2.3.4' }))).toThrow(
        ForbiddenException,
      );
  });
});

describe('periodRange', () => {
  // 2026-12-31 20:00 UTC = 2027-01-01 03:00 in Vietnam
  const now = new Date('2026-12-31T20:00:00Z');
  it('uses Vietnam days', () => {
    expect(periodRange('today', now).from.toISOString()).toBe('2026-12-31T17:00:00.000Z');
    expect(periodRange('yesterday', now).from.toISOString()).toBe('2026-12-30T17:00:00.000Z');
    expect(periodRange('month', now).from.toISOString()).toBe('2026-12-31T17:00:00.000Z');
    expect(periodRange('last7', now).from.toISOString()).toBe('2026-12-25T17:00:00.000Z');
  });
});

describe('summarizePack', () => {
  const now = new Date('2026-12-31T05:00:00Z');
  it('counts and ranks without customer data', () => {
    const r = summarizePack(
      [
        { status: 'new', channel: 'shopee', orderedAt: new Date('2026-12-29T05:00:00Z'), shipByAt: new Date('2026-12-30T00:00:00Z'), lines: [{ name: 'A', qty: 2 }] },
        { status: 'packing', channel: 'tiktok', orderedAt: new Date('2026-12-31T01:00:00Z'), shipByAt: null, lines: [{ name: 'A', qty: 1 }, { name: 'B', qty: 5 }] },
      ],
      now,
    );
    expect(r).toMatchObject({ waiting: 2, pastShipBy: 1, oldestOrderedDaysAgo: 2, totalUnits: 8 });
    expect(r.byChannel).toEqual({ shopee: 1, tiktok: 1 });
    expect(r.topItems[0]).toEqual({ name: 'B', qty: 5 });
  });
});
