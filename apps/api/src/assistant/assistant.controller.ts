import type { Prisma } from '@sugami/db';
import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { z } from 'zod';
import { Public } from '../auth/decorators.js';
import { parseInput } from '../common/validation.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { GROUPS, PERIODS, periodRange, summarizeOrders, summarizePack } from './assistant-summary.js';
import { AssistantGuard } from './assistant.guard.js';

const STATUSES = ['new', 'confirmed', 'packing', 'shipped', 'delivered', 'completed', 'cancelled', 'returned'] as const;
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD');
const OrdersQuery = z.object({
  /** Comma list. Default: everything except cancelled and returned. */
  status: z.string().optional(),
  channel: z.string().trim().max(32).optional(),
  period: z.enum(PERIODS).optional(),
  /** Vietnam calendar days, both ends included. Win over `period`. */
  from: day.optional(),
  to: day.optional(),
  dateField: z.enum(['ordered', 'completed']).default('ordered'),
  minTotal: z.coerce.number().int().min(0).optional(),
  maxTotal: z.coerce.number().int().min(0).optional(),
  /** Text in a line's product name or SKU. */
  product: z.string().trim().min(1).max(80).optional(),
  /** Only orders still to pack whose marketplace hand-over deadline has passed. */
  overdue: z.enum(['1', 'true']).optional(),
  groupBy: z.enum(GROUPS).default('none'),
  list: z.coerce.number().int().min(0).max(20).default(0),
  sort: z.enum(['total', 'ordered']).default('ordered'),
  order: z.enum(['asc', 'desc']).default('desc'),
  /** rows=1: raw filtered order rows, paged, for the caller to count and add up itself. */
  rows: z.enum(['1', 'true']).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(500).default(500),
});
const VN_OFFSET = '+07:00';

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

  /**
   * One flexible, read-only order query: filter by status, channel, dates, amount, product and overdue;
   * returns count and total, optionally grouped (day, status, channel, product) and/or the top orders.
   * Built only from the fixed filters above (no SQL from the caller); no customer data is selected.
   */
  @Get('orders')
  async orders(@Query() rawQuery: unknown) {
    const q = parseInput(OrdersQuery, rawQuery);
    const statuses = q.status
      ? parseInput(z.array(z.enum(STATUSES)).min(1), q.status.split(',').map((x) => x.trim()))
      : (STATUSES.filter((x) => x !== 'cancelled' && x !== 'returned') as (typeof STATUSES)[number][]);
    const now = new Date();
    let range: { from?: Date; to?: Date } = {};
    if (q.period) range = periodRange(q.period, now);
    if (q.from) range.from = new Date(`${q.from}T00:00:00${VN_OFFSET}`);
    if (q.to) range.to = new Date(new Date(`${q.to}T00:00:00${VN_OFFSET}`).getTime() + 86_400_000);
    const dateCol = q.dateField === 'completed' ? 'completedAt' : 'orderedAt';
    const where: Prisma.OrderWhereInput = {
      status: { in: statuses },
      ...(q.channel ? { channel: { code: q.channel } } : {}),
      ...(range.from || range.to ? { [dateCol]: { ...(range.from ? { gte: range.from } : {}), ...(range.to ? { lt: range.to } : {}) } } : {}),
      ...(q.minTotal !== undefined || q.maxTotal !== undefined
        ? { total: { ...(q.minTotal !== undefined ? { gte: q.minTotal } : {}), ...(q.maxTotal !== undefined ? { lte: q.maxTotal } : {}) } }
        : {}),
      ...(q.product ? { lines: { some: { OR: [{ name: { contains: q.product } }, { sku: { contains: q.product } }] } } } : {}),
      ...(q.overdue ? { status: { in: statuses.filter((x) => ['new', 'confirmed', 'packing'].includes(x)) }, shipByAt: { lt: now } } : {}),
    };
    if (q.rows) {
      const db = this.prisma.client;
      const [total, page] = await Promise.all([
        db.order.count({ where }),
        db.order.findMany({
          where,
          orderBy: [{ orderedAt: 'desc' }, { id: 'asc' }],
          skip: (q.page - 1) * q.pageSize,
          take: q.pageSize,
          select: {
            code: true,
            status: true,
            total: true,
            paidAmount: true,
            shippingFee: true,
            platformFee: true,
            orderedAt: true,
            completedAt: true,
            shipByAt: true,
            channel: { select: { code: true } },
            lines: { select: { name: true, sku: true, qty: true, lineTotal: true }, orderBy: { sort: 'asc' } },
          },
        }),
      ]);
      // No customer, phone, address or internal note fields are selected.
      return {
        total,
        page: q.page,
        pageSize: q.pageSize,
        statuses,
        rows: page.map((r) => ({
          code: r.code,
          status: r.status,
          channel: r.channel.code,
          total: Number(r.total),
          paid: Number(r.paidAmount),
          shippingFee: Number(r.shippingFee),
          platformFee: Number(r.platformFee),
          orderedAt: r.orderedAt.toISOString(),
          completedAt: r.completedAt?.toISOString() ?? null,
          shipByAt: r.shipByAt?.toISOString() ?? null,
          lines: r.lines.map((l) => ({ name: l.name, sku: l.sku, qty: Number(l.qty), lineTotal: Number(l.lineTotal) })),
        })),
      };
    }
    const rows = await this.prisma.client.order.findMany({
      where,
      take: 20_000,
      select: {
        code: true,
        status: true,
        total: true,
        orderedAt: true,
        shipByAt: true,
        channel: { select: { code: true } },
        lines: { select: { name: true, sku: true, qty: true, lineTotal: true }, orderBy: { sort: 'asc' } },
      },
    });
    const result = summarizeOrders(
      rows.map((r) => ({
        code: r.code,
        status: r.status,
        channel: r.channel.code,
        total: Number(r.total),
        orderedAt: r.orderedAt,
        shipByAt: r.shipByAt,
        lines: r.lines.map((l) => ({ name: l.name, sku: l.sku, qty: Number(l.qty), lineTotal: Number(l.lineTotal) })),
      })),
      { groupBy: q.groupBy, listLimit: q.list, sort: q.sort, asc: q.order === 'asc', product: q.product?.toLowerCase(), now },
    );
    return { ...result, statuses, dateField: q.dateField, truncated: rows.length >= 20_000 };
  }
}
