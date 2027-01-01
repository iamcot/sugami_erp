import { randomUUID } from 'node:crypto';
import { type INestApplication } from '@nestjs/common';
import type { PrismaClient } from '@sugami/db';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaService } from '../prisma/prisma.service.js';
import { createTestApp } from '../test/app.js';

describe.skipIf(!process.env.DATABASE_URL)('assistant stock API (MySQL)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  const run = randomUUID().slice(0, 6).toUpperCase();
  const sku = `${run}-1`;
  const wh = `AS-${run}`;
  const before = { secret: process.env.ASSISTANT_API_SECRET, write: process.env.ASSISTANT_WRITE };

  const get = (path: string) =>
    request(app.getHttpServer()).get(`/api/assistant${path}`).set('x-assistant-secret', 'test-secret');
  const post = (path: string, body: object = {}) =>
    request(app.getHttpServer())
      .post(`/api/assistant${path}`)
      .set('x-assistant-secret', 'test-secret')
      .send(body);
  const onHand = async () => (await get(`/inventory?q=${sku}`).expect(200)).body.data[0].onHand as number;
  const draft = (type: string, line: object) =>
    post('/stock-documents', { type, warehouseCode: wh, reason: 'thử', lines: [{ sku, ...line }] });

  beforeAll(async () => {
    process.env.ASSISTANT_API_SECRET = 'test-secret';
    process.env.ASSISTANT_WRITE = 'on';
    app = await createTestApp();
    db = app.get(PrismaService).client;
    await db.warehouse.create({ data: { code: wh, name: 'Kho test trợ lý' } });
    await db.product.create({
      data: {
        code: `${run}-P`,
        name: 'Gấu thử',
        searchKey: 'gau thu',
        status: 'active',
        variants: { create: [{ sku, optionValues: [], price: 100000n }] },
      },
    });
  });

  afterAll(async () => {
    for (const [k, v] of [
      ['ASSISTANT_API_SECRET', before.secret],
      ['ASSISTANT_WRITE', before.write],
    ] as const)
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    const w = db && (await db.warehouse.findFirst({ where: { code: wh } }));
    if (w) {
      await db.stockMovement.deleteMany({ where: { warehouseId: w.id } });
      await db.stockLevel.deleteMany({ where: { warehouseId: w.id } });
      await db.stockDocument.deleteMany({ where: { warehouseId: w.id } });
      await db.warehouse.delete({ where: { id: w.id } });
      await db.product.deleteMany({ where: { code: `${run}-P` } });
    }
    await app?.close();
  });

  it('needs the secret, and the write switch for changes only', async () => {
    await request(app.getHttpServer()).get('/api/assistant/inventory').expect(403);
    process.env.ASSISTANT_WRITE = 'off';
    await draft('count', { quantity: 1 }).expect(403);
    await post('/stock-documents/NOPE/confirm').expect(403);
    await post('/stock-documents/NOPE/cancel').expect(403);
    await get('/inventory').expect(200);
    process.env.ASSISTANT_WRITE = 'on';
  });

  it('creates a marked draft that moves no stock until confirmed', async () => {
    await post('/stock-documents', {
      type: 'receipt',
      warehouseCode: wh,
      confirm: true,
      lines: [{ sku, quantity: 10, unitCost: 50000 }],
    }).expect(400);
    const { document } = (await draft('receipt', { quantity: 10, unitCost: 50000 }).expect(201)).body;
    expect(document).toMatchObject({ status: 'draft', reason: 'Meo Meo: thử' });
    expect(await onHand()).toBe(0);
    await post(`/stock-documents/${document.code}/confirm`).expect(200);
    expect(await onHand()).toBe(10);
    // confirming twice must not add the goods twice
    await post(`/stock-documents/${document.code}/confirm`).expect(409);
    expect(await onHand()).toBe(10);
  });

  it('counts, cancels with reversing movements, and shows the stock card', async () => {
    const { document } = (await draft('count', { quantity: 7 }).expect(201)).body;
    expect(document.lines[0]).toMatchObject({ quantity: 7, onHand: 10 });
    await post(`/stock-documents/${document.code}/confirm`).expect(200);
    expect(await onHand()).toBe(7);
    await post(`/stock-documents/${document.code}/cancel`).expect(200);
    expect(await onHand()).toBe(10);
    const card = (await get(`/inventory/${sku}/movements`).expect(200)).body;
    expect(card.movements.map((m: { qtyDelta: number }) => m.qtyDelta)).toEqual([3, -3, 10]);
    expect(card.movements[1]).toMatchObject({ type: 'count', balanceAfter: 7, document: document.code });
    expect(card.movements[0]).not.toHaveProperty('note');
    const list = (await get('/stock-documents?status=confirmed&type=receipt').expect(200)).body;
    expect(list.data.some((d: { warehouse: { code: string } }) => d.warehouse.code === wh)).toBe(true);
  });

  it('gives platform fees next to revenue', async () => {
    for (const path of ['/revenue?period=last30', '/orders?groupBy=channel'])
      expect((await get(path).expect(200)).body).toMatchObject({
        platformFee: expect.any(Number),
        ordersWithFee: expect.any(Number),
      });
  });

  it('rejects unknown shops, SKUs and documents', async () => {
    await get('/inventory?shop=khong-co-shop-nay').expect(404);
    await get('/inventory/NOPE-X/movements').expect(404);
    await get('/stock-documents/NOPE').expect(404);
  });
});
