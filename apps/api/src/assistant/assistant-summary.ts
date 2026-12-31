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
