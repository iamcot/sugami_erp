import { DEFAULT_SHOP_ID, runAsShop } from '@sugami/db';
import { NotFoundException } from '@nestjs/common';
import { z } from 'zod';
import { parseInput } from '../common/validation.js';
import type { PrismaService } from '../prisma/prisma.service.js';

const ShopFilter = z.object({ shop: z.string().trim().min(1).max(60).optional() });

/** Runs `fn` for the shop named in `?shop=` (part of the name, any case); Sugami when none is given. */
export async function inShop<T>(prisma: PrismaService, rawQuery: unknown, fn: () => Promise<T>): Promise<T> {
  const { shop } = parseInput(ShopFilter, rawQuery);
  if (!shop) return runAsShop(DEFAULT_SHOP_ID, fn);
  const found = await prisma.client.$queryRaw<{ id: string; name: string }[]>`
    SELECT id, name FROM shops WHERE LOWER(name) LIKE ${`%${shop.toLowerCase().replace(/[%_]/g, '')}%`} LIMIT 2`;
  if (found.length !== 1) {
    const all = await prisma.client.$queryRaw<{ name: string }[]>`SELECT name FROM shops ORDER BY name`;
    throw new NotFoundException(`Không rõ cửa hàng "${shop}" (có: ${all.map((x) => x.name).join(', ')})`);
  }
  return runAsShop(found[0]!.id, fn);
}
