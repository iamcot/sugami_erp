import { vnDayStart } from '../dashboard/dashboard.controller.js';

const DAY = 86_400_000;
const VN = 7 * 3_600_000;

export const PERIODS = ['today', 'yesterday', 'last7', 'last30', 'month'] as const;
export type Period = (typeof PERIODS)[number];

/** Vietnam-calendar range [from, to) for a period. Same day boundaries as the dashboard. */
export function periodRange(period: Period, now: Date): { from: Date; to: Date } {
  const today = vnDayStart(now);
  const tomorrow = new Date(today.getTime() + DAY);
  switch (period) {
    case 'today':
      return { from: today, to: tomorrow };
    case 'yesterday':
      return { from: new Date(today.getTime() - DAY), to: today };
    case 'last7':
      return { from: new Date(today.getTime() - 6 * DAY), to: tomorrow };
    case 'last30':
      return { from: new Date(today.getTime() - 29 * DAY), to: tomorrow };
    case 'month': {
      const vn = new Date(today.getTime() + VN);
      const first = Date.UTC(vn.getUTCFullYear(), vn.getUTCMonth(), 1) - VN;
      return { from: new Date(first), to: tomorrow };
    }
  }
}

export interface PackOrder {
  status: string;
  channel: string;
  orderedAt: Date;
  shipByAt: Date | null;
  lines: { name: string; qty: number }[];
}

/** What the voice assistant may say about orders waiting to be packed. No customer data. */
export function summarizePack(orders: PackOrder[], now: Date, topItems = 6) {
  const count = (key: (o: PackOrder) => string) => {
    const m: Record<string, number> = {};
    for (const o of orders) m[key(o)] = (m[key(o)] ?? 0) + 1;
    return m;
  };
  const items = new Map<string, number>();
  for (const o of orders) for (const l of o.lines) items.set(l.name, (items.get(l.name) ?? 0) + l.qty);
  const oldest = orders.reduce<Date | null>((a, o) => (!a || o.orderedAt < a ? o.orderedAt : a), null);
  return {
    waiting: orders.length,
    byStatus: count((o) => o.status),
    byChannel: count((o) => o.channel),
    pastShipBy: orders.filter((o) => o.shipByAt && o.shipByAt < now).length,
    oldestOrderedDaysAgo: oldest ? Math.floor((now.getTime() - oldest.getTime()) / DAY) : null,
    totalUnits: [...items.values()].reduce((a, b) => a + b, 0),
    topItems: [...items.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, topItems)
      .map(([name, qty]) => ({ name, qty })),
  };
}

export const GROUPS = ['none', 'day', 'status', 'channel', 'product'] as const;
export type GroupBy = (typeof GROUPS)[number];

export interface QueryRow {
  code: string;
  status: string;
  channel: string;
  total: number;
  /** Marketplace fee as reported by Pancake; 0 = none or not reported yet. */
  platformFee: number;
  orderedAt: Date;
  shipByAt: Date | null;
  lines: { name: string; sku: string; qty: number; lineTotal: number }[];
}

const vnDay = (t: Date) => new Date(t.getTime() + VN).toISOString().slice(0, 10);

/**
 * Totals, optional grouping and an optional list for the flexible order query. No customer data in or out.
 * `product` (already lower-cased) limits product grouping and line counts to matching lines.
 */
export function summarizeOrders(
  rows: QueryRow[],
  o: {
    groupBy: GroupBy;
    listLimit: number;
    sort: 'total' | 'ordered';
    asc: boolean;
    product?: string;
    now: Date;
  },
) {
  const match = (l: QueryRow['lines'][number]) =>
    !o.product || l.name.toLowerCase().includes(o.product) || l.sku.toLowerCase().includes(o.product);
  const groups = new Map<string, { orders: number; revenue: number; platformFee?: number; units?: number }>();
  const bump = (k: string, rev: number, fee?: number, units?: number) => {
    const g = groups.get(k) ?? { orders: 0, revenue: 0, ...(units !== undefined ? { units: 0 } : {}) };
    g.orders++;
    g.revenue += rev;
    if (fee !== undefined) g.platformFee = (g.platformFee ?? 0) + fee;
    if (units !== undefined) g.units = (g.units ?? 0) + units;
    groups.set(k, g);
  };
  for (const r of rows) {
    if (o.groupBy === 'day') bump(vnDay(r.orderedAt), r.total, r.platformFee);
    else if (o.groupBy === 'status') bump(r.status, r.total, r.platformFee);
    else if (o.groupBy === 'channel') bump(r.channel, r.total, r.platformFee);
    else if (o.groupBy === 'product')
      for (const l of r.lines.filter(match)) bump(l.name, l.lineTotal, undefined, l.qty);
  }
  const sorted = [...rows].sort((a, b) =>
    o.sort === 'total' ? a.total - b.total : a.orderedAt.getTime() - b.orderedAt.getTime(),
  );
  if (!o.asc) sorted.reverse();
  const entries = [...groups.entries()];
  if (o.groupBy === 'day') entries.sort((a, b) => a[0].localeCompare(b[0]));
  else entries.sort((a, b) => b[1].revenue - a[1].revenue);
  return {
    orders: rows.length,
    revenue: rows.reduce((a, r) => a + r.total, 0),
    platformFee: rows.reduce((a, r) => a + r.platformFee, 0),
    ordersWithFee: rows.filter((r) => r.platformFee > 0).length,
    ...(o.groupBy !== 'none'
      ? { groupBy: o.groupBy, groups: entries.slice(0, 15).map(([key, v]) => ({ key, ...v })) }
      : {}),
    ...(o.listLimit > 0
      ? {
          list: sorted.slice(0, o.listLimit).map((r) => ({
            code: r.code,
            status: r.status,
            channel: r.channel,
            total: r.total,
            platformFee: r.platformFee,
            orderedAt: r.orderedAt.toISOString(),
            overdue: !!r.shipByAt && r.shipByAt < o.now && ['new', 'confirmed', 'packing'].includes(r.status),
            items: r.lines.reduce((a, l) => a + l.qty, 0),
            firstItem: r.lines[0]?.name ?? null,
          })),
        }
      : {}),
  };
}
