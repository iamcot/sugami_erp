import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { z } from 'zod';
import { Public } from '../auth/decorators.js';
import { parseInput } from '../common/validation.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { PERIODS, periodRange, summarizePack } from './assistant-summary.js';
import { AssistantGuard } from './assistant.guard.js';

const RevenueQuery = z.object({ period: z.enum(PERIODS).default('today') });

/**
 * Fixed, read-only answers for the Meo Meo voice assistant (called from the iMac, see AssistantGuard).
 * Aggregates only: no customer names, phones or addresses ever leave here.
 */
@Controller('assistant')
@Public()
@UseGuards(AssistantGuard)
export class AssistantController {
  constructor(private readonly prisma: PrismaService) {}

  /** Orders still to pack: the same statuses as the "Chờ đóng gói" group of the orders list. */
  @Get('orders-to-pack')
  async ordersToPack() {
    const rows = await this.prisma.client.order.findMany({
      where: { status: { in: ['new', 'confirmed', 'packing'] } },
      select: {
        status: true,
        orderedAt: true,
        shipByAt: true,
        channel: { select: { code: true } },
        lines: { select: { name: true, qty: true } },
      },
    });
    return summarizePack(
      rows.map((o) => ({
        status: o.status,
        channel: o.channel.code,
        orderedAt: o.orderedAt,
        shipByAt: o.shipByAt,
        lines: o.lines.map((l) => ({ name: l.name, qty: Number(l.qty) })),
      })),
      new Date(),
    );
  }

  /**
   * Revenue as the dashboard counts it: sum of order totals by order date (Vietnam days),
   * leaving out cancelled and returned orders. Shipping and platform fees are not subtracted.
   */
  @Get('revenue')
  async revenue(@Query() rawQuery: unknown) {
    const { period } = parseInput(RevenueQuery, rawQuery);
    const { from, to } = periodRange(period, new Date());
    const orders = await this.prisma.client.order.findMany({
      where: { status: { notIn: ['cancelled', 'returned'] }, orderedAt: { gte: from, lt: to } },
      select: { total: true, channel: { select: { code: true } } },
    });
    const byChannel: Record<string, { orders: number; revenue: number }> = {};
    let revenue = 0;
    for (const o of orders) {
      const c = (byChannel[o.channel.code] ??= { orders: 0, revenue: 0 });
      c.orders++;
      c.revenue += Number(o.total);
      revenue += Number(o.total);
    }
    return { period, orders: orders.length, revenue, byChannel };
  }
}
