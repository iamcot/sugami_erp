import { currentShopId, DEFAULT_SHOP_ID, runAsShop, type Prisma } from '@sugami/db';
import { Controller, Get, NotFoundException, Query, UseGuards } from '@nestjs/common';
import { z } from 'zod';
import { Public } from '../auth/decorators.js';
import { parseInput } from '../common/validation.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { GROUPS, PERIODS, periodRange, summarizeOrders, summarizePack } from './assistant-summary.js';
import { AssistantGuard } from './assistant.guard.js';

const STATUSES = ['new', 'confirmed', 'packing', 'shipped', 'delivered', 'completed', 'cancelled', 'returned'] as const;
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD');
const ShopFilter = z.object({ shop: z.string().trim().min(1).max(60).optional() });
const OrdersQuery = z.object({
  /** Shop name (part of it is fine). Default: Sugami. */
  shop: z.string().trim().min(1).max(60).optional(),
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
const ProductsQuery = z.object({
  shop: z.string().trim().min(1).max(60).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(500).default(500),
});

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

  /** Runs `fn` for the shop named in `?shop=` (part of the name, any case); Sugami when none is given. */
  private async inShop<T>(rawQuery: unknown, fn: () => Promise<T>): Promise<T> {
    const { shop } = parseInput(ShopFilter, rawQuery);
    if (!shop) return runAsShop(DEFAULT_SHOP_ID, fn);
    const found = await this.prisma.client.$queryRaw<{ id: string; name: string }[]>`
      SELECT id, name FROM shops WHERE LOWER(name) LIKE ${`%${shop.toLowerCase().replace(/[%_]/g, '')}%`} LIMIT 2`;
    if (found.length !== 1) {
      const all = await this.prisma.client.$queryRaw<{ name: string }[]>`SELECT name FROM shops ORDER BY name`;
      throw new NotFoundException(`Không rõ cửa hàng "${shop}" (có: ${all.map((x) => x.name).join(', ')})`);
    }
    return runAsShop(found[0]!.id, fn);
  }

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
  orders(@Query() rawQuery: unknown) {
    return this.inShop(rawQuery, () => this.ordersInShop(rawQuery));
  }

  private async ordersInShop(rawQuery: unknown) {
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

  /**
   * One row per sellable variant for restocking and promotion advice: stock, price, cost, and sales over the
   * last 30 and 90 days and the last sale ever (cancelled and returned orders left out). The caller does the ranking and maths.
   * No customer data. Stock can be negative: the caller must treat those rows as unreliable.
   */
  @Get('products')
  products(@Query() rawQuery: unknown) {
    return this.inShop(rawQuery, () => this.productsInShop(rawQuery));
  }

  private async productsInShop(rawQuery: unknown) {
    const q = parseInput(ProductsQuery, rawQuery);
    const db = this.prisma.client;
    const shop = currentShopId();
    const now = new Date();
    const d30 = new Date(periodRange('last30', now).from);
    const d90 = new Date(periodRange('today', now).from.getTime() - 89 * 86_400_000);
    const offset = (q.page - 1) * q.pageSize;
    const [rows, count, gap] = await Promise.all([
      db.$queryRaw<Record<string, unknown>[]>`
        SELECT v.sku, p.name AS product, v.option_values AS options, c.name AS category,
               v.price, v.cost_avg AS cost, v.created_at AS createdAt,
               COALESCE(st.on_hand, 0) AS onHand,
               COALESCE(s.units30, 0) AS units30, COALESCE(s.units90, 0) AS units90,
               COALESCE(s.revenue90, 0) AS revenue90, COALESCE(s.cost90, 0) AS cost90,
               COALESCE(s.missing_cost90, 0) AS missingCost90, s.last_sold AS lastSoldAt
        FROM variants v
        JOIN products p ON p.id = v.product_id AND p.status = 'active' AND p.kind = 'goods'
        LEFT JOIN categories c ON c.id = p.category_id
        LEFT JOIN (SELECT variant_id, SUM(on_hand) AS on_hand FROM stock_levels GROUP BY variant_id) st ON st.variant_id = v.id
        LEFT JOIN (
          SELECT l.variant_id,
                 SUM(CASE WHEN o.ordered_at >= ${d30} THEN l.qty ELSE 0 END) AS units30,
                 SUM(CASE WHEN o.ordered_at >= ${d90} THEN l.qty ELSE 0 END) AS units90,
                 SUM(CASE WHEN o.ordered_at >= ${d90} THEN l.line_total ELSE 0 END) AS revenue90,
                 SUM(CASE WHEN o.ordered_at >= ${d90} THEN l.qty * COALESCE(l.cost_snapshot, 0) ELSE 0 END) AS cost90,
                 SUM(CASE WHEN o.ordered_at >= ${d90} AND (l.cost_snapshot IS NULL OR l.cost_snapshot = 0) THEN l.qty ELSE 0 END) AS missing_cost90,
                 MAX(o.ordered_at) AS last_sold
          FROM order_lines l JOIN orders o ON o.id = l.order_id
          WHERE o.shop_id = ${shop} AND o.status NOT IN ('cancelled', 'returned') AND l.variant_id IS NOT NULL
          GROUP BY l.variant_id
        ) s ON s.variant_id = v.id
        WHERE v.shop_id = ${shop} AND v.status = 'active'
        ORDER BY v.sku
        LIMIT ${q.pageSize} OFFSET ${offset}`,
      db.$queryRaw<{ n: unknown }[]>`
        SELECT COUNT(*) AS n FROM variants v
        JOIN products p ON p.id = v.product_id AND p.status = 'active' AND p.kind = 'goods'
        WHERE v.shop_id = ${shop} AND v.status = 'active'`,
      // Marketplace lines not linked to a SKU cannot be counted per product: tell the caller how much is missing.
      db.$queryRaw<{ unlinked_lines: unknown; units: unknown; all_lines: unknown }[]>`
        SELECT COALESCE(SUM(l.variant_id IS NULL), 0) AS unlinked_lines, COALESCE(SUM(CASE WHEN l.variant_id IS NULL THEN l.qty ELSE 0 END), 0) AS units,
               COUNT(*) AS all_lines
        FROM order_lines l JOIN orders o ON o.id = l.order_id
        WHERE o.shop_id = ${shop} AND o.status NOT IN ('cancelled', 'returned') AND o.ordered_at >= ${d90}`,
    ]);
    const n = (v: unknown) => Number(v ?? 0);
    return {
      total: n(count[0]?.n),
      page: q.page,
      pageSize: q.pageSize,
      unlinked90: { lines: n(gap[0]?.unlinked_lines), units: n(gap[0]?.units), ofLines: n(gap[0]?.all_lines) },
      rows: rows.map((r) => ({
        sku: String(r.sku),
        product: String(r.product),
        options: r.options,
        category: (r.category as string | null) ?? null,
        price: n(r.price),
        cost: n(r.cost),
        createdAt: r.createdAt instanceof Date ? r.createdAt.toISOString() : String(r.createdAt),
        onHand: n(r.onHand),
        units30: n(r.units30),
        units90: n(r.units90),
        revenue90: n(r.revenue90),
        cost90: n(r.cost90),
        missingCost90: n(r.missingCost90),
        lastSoldAt: r.lastSoldAt instanceof Date ? r.lastSoldAt.toISOString() : null,
      })),
    };
  }
}
